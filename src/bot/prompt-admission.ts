import { capturePromptOrigin, type SessionStartRequest } from './session-start.js';
import type { Context } from 'grammy';
import type { PendingPromptContent, TopicSession } from '../../shared/contracts.js';
import type { BotOptions } from '../bot.js';
import type { PromptExtension } from '../telegram-commands.js';
import { randomBytes } from 'node:crypto';
import type { PendingSkillKey } from '../store.js';
import { findInstance, refreshTermination } from '../config.js';
import { contextDestination, replyTo } from '../telegram-destination.js';
import { sameTopicDestination } from '../../shared/topic-destination.js';
import type { PromptProposal } from './types.js';
import type { CapacityAdmission } from './capacity-admission.js';
import type { PromptPreparation as QueuedPreparation } from '../store/prompt-queue.js';
import type { PromptPreparation } from './prompt-preparation.js';
import type { BotPresets } from './presets.js';

export interface PromptAdmissionDependencies {
  options: Pick<BotOptions, 'config' | 'store'>;
  id(): number;
  stopped(): boolean;
  capacity: CapacityAdmission;
  currentAdmin(ctx: Context): Promise<boolean>;
  authorize(chatId: number, userId: number): Promise<void>;
  sessionAssigned(session: TopicSession): boolean;
  requireSessionAssignment(session: TopicSession): void;
  assignedId(chatId: number): number;
  usersCanProposePrompts(chatId: number): boolean;
  allMessagesArePrompts(chatId: number): boolean;
  folderSettings(chatId: number): {instanceId: number; defaultDir: string; options: string[]};
  skillKey(ctx: Context): PendingSkillKey;
  defaultNewTopicSkills(chatId: number): string[];
  choosePromptPreset: BotPresets['choosePromptPreset'];
  drainPrompts(session: TopicSession): Promise<void>;
  preparePrompt: PromptPreparation['preparePrompt'];
  startSession(request:SessionStartRequest,cwd?:string,authorityUserId?:number):Promise<void>;
  albumContexts(ctx: Context): readonly Context[];
}

export class PromptAdmission {
  private admissionEpoch = 0;
  private readonly promptProposals = new Map<string, PromptProposal>();
  constructor(private readonly deps: PromptAdmissionDependencies) {}
  get epoch(): number { return this.admissionEpoch; }
  clear(): void {
    this.deps.capacity.clear();
    this.admissionEpoch++;
    this.promptProposals.clear();
  }
  invalidateProposals(sessionId: string): void {
    for (const [token, proposal] of this.promptProposals) if (proposal.sessionId === sessionId) this.promptProposals.delete(token);
  }
  async routePrompt(ctx: Context, content: PendingPromptContent, session?: TopicSession, extensions: readonly PromptExtension[] = [], worktree = false, frozenSkills?: {names:string[];topicSkills:string[]}): Promise<void> {
    const epoch = this.admissionEpoch;
    const generation = session ? this.deps.options.store.getSessionGeneration(session.id) : undefined;
    const instanceId = this.deps.assignedId(ctx.chat!.id);
    const hasTask = !!content.text.trim() || !!content.images?.length || !!content.documents?.length;
    const admin = await this.deps.currentAdmin(ctx);
    if (!admin && !this.deps.usersCanProposePrompts(ctx.chat!.id)) return;
    const preparations = extensions.filter(extension => extension.kind !== 'skill');
    if (preparations.length && !admin) {
      await replyTo(ctx, contextDestination(ctx), 'Prompt preparations require a group administrator.');
      return;
    }
    await this.deps.authorize(ctx.chat!.id, ctx.from!.id);
    if (session) {
      this.deps.requireSessionAssignment(session);
      if (session.status !== 'open') { await replyTo(ctx, contextDestination(ctx), 'This session is archived. Reopen the topic before sending instructions.'); return; }
    }
    if (session?.runtime.kind === 'attached' && preparations.length) throw new Error('Attached sessions cannot run prompt preparations.');
    const skillKey = this.deps.skillKey(ctx);
    const pendingSkills = frozenSkills?.names ?? this.deps.options.store.getPendingSkills(skillKey);
    const topicSkills = frozenSkills ? frozenSkills.topicSkills : session ? this.deps.options.store.getNewTopicSkills(session.id) : this.deps.defaultNewTopicSkills(ctx.chat!.id);
    const mentionedSkills = !hasTask || worktree ? [] : [...new Set([...topicSkills,...pendingSkills,...extensions.flatMap(extension => extension.kind === 'skill' ? [extension.name] : [])])];
    if (!session && mentionedSkills.length) content = {...content,text:`${mentionedSkills.map(name => `/skill:${name}`).join(' ')}\n\n${content.text}`};
    const selected = {key:skillKey,names:admin ? pendingSkills : [...new Set([...pendingSkills,...extensions.flatMap(extension => extension.kind === 'skill' ? [extension.name] : [])])],topicSkills};
    if (!session && (admin || this.deps.folderSettings(ctx.chat!.id).options.length > 1)) {
      await this.deps.startSession(this.startRequest(ctx,{
        task:hasTask ? content : undefined,extensions,worktree,skills:{names:selected.names,topicSkills},
        proposalMode:admin ? undefined : this.deps.allMessagesArePrompts(ctx.chat!.id),
      }),undefined,admin ? ctx.from!.id : undefined);
      return;
    }
    if (session && extensions.some(extension => extension.kind === 'model-preset' && extension.name === undefined)) {
      const originalContent = structuredClone(content);
      const originalExtensions = structuredClone(extensions);
      await this.deps.choosePromptPreset({
        userId:ctx.from!.id,destination:contextDestination(ctx),instanceId,cwd:session.cwd,
        sessionId:session.id,generation,
        check:() => {
          if (this.deps.stopped() || refreshTermination(this.deps.options.config) || epoch !== this.admissionEpoch) throw new Error('The service is stopping');
          this.deps.requireSessionAssignment(session);
          if (this.deps.options.store.getSessionGeneration(session.id) !== generation ||
              this.deps.options.store.getTopic({botId:this.deps.id(),destination:contextDestination(ctx)})?.id !== session.id ||
              this.deps.options.store.getSession(session.id)?.status !== 'open')
            throw new Error('The session changed before the prompt could run');
        },
        resume:name => this.routePrompt(ctx,originalContent,session,
          originalExtensions.map(extension => extension.kind === 'model-preset' && extension.name === undefined ? {...extension,name} : extension),
          worktree,{names:[...pendingSkills],topicSkills}),
      });
      return;
    }
    if (this.deps.assignedId(ctx.chat!.id) !== instanceId) throw new Error('The group instance assignment changed');
    if (session && (this.deps.options.store.getSessionGeneration(session.id) !== generation ||
        this.deps.options.store.getSession(session.id)?.status !== 'open')) throw new Error('The session changed while downloading the image');
    if (admin && session) {
      // Preparation-only commands are immediate controls, not durable task intent to replay after a failure.
      if (hasTask) await this.submitSessionPrompt(ctx,session,content,selected,ctx,{skills:mentionedSkills,extensions:preparations});
      else await this.deps.preparePrompt(ctx,session,preparations);
      return;
    }
    const now = Date.now();
    for (const [token, proposal] of this.promptProposals) if (proposal.expires <= now) this.promptProposals.delete(token);
    const token = randomBytes(16).toString('base64url');
    const message = await replyTo(ctx, contextDestination(ctx), 'Approve this prompt?', {
      reply_parameters:{message_id:ctx.message!.message_id,allow_sending_without_reply:true},
      reply_markup:{inline_keyboard:[[{text:'Approve prompt',callback_data:`prompt:approve:${token}`}]]},
    });
    this.promptProposals.set(token, {
      source:ctx,content:structuredClone(content),instanceId,worktree,
      ...(session ? {sessionId:session.id,generation:this.deps.options.store.getSessionGeneration(session.id)}
        : {folderFingerprint:JSON.stringify(this.deps.folderSettings(ctx.chat!.id))}),
      skills:selected,allMessagesArePrompts:this.deps.allMessagesArePrompts(ctx.chat!.id),messageId:message.message_id,expires:now+600000,
    });
  }
  private startRequest(source:Context,request:Omit<SessionStartRequest,'origin'|'instanceId'|'target'>):SessionStartRequest {
    return {...structuredClone(request),origin:capturePromptOrigin(source,this.deps.albumContexts(source)),
      instanceId:this.deps.assignedId(source.chat!.id),target:{kind:'new'}};
  }
  async approvePrompt(ctx: Context, token: string): Promise<void> {
    const proposal = this.promptProposals.get(token);
    const message = ctx.callbackQuery && 'message' in ctx.callbackQuery ? ctx.callbackQuery.message : undefined;
    if (!proposal || !message || !ctx.chat || ctx.chat.type !== 'supergroup' ||
        ctx.chat.id !== proposal.source.chat!.id || message.message_id !== proposal.messageId ||
        !sameTopicDestination(contextDestination(ctx), contextDestination(proposal.source)) ||
        !('from' in message) || message.from?.id !== this.deps.id() || 'forward_origin' in message || 'forward_date' in message) return;
    if (!(await this.deps.currentAdmin(ctx))) {
      await ctx.answerCallbackQuery('Only an admin authorized for the target session or new-topic creation can approve this prompt.');
      return;
    }
    await this.deps.authorize(ctx.chat.id, ctx.from!.id);
    const session = proposal.sessionId ? this.deps.options.store.getSession(proposal.sessionId) : undefined;
    if (proposal.expires <= Date.now() || !this.deps.usersCanProposePrompts(ctx.chat.id) ||
        this.deps.allMessagesArePrompts(ctx.chat.id) !== proposal.allMessagesArePrompts ||
        findInstance(this.deps.options.config,this.deps.id(),ctx.chat.id)?.instance.id !== proposal.instanceId ||
        (!proposal.sessionId && proposal.folderFingerprint !== JSON.stringify(this.deps.folderSettings(ctx.chat.id))) ||
        (proposal.sessionId && (!session || !this.deps.sessionAssigned(session) || session.status !== 'open' ||
          this.deps.options.store.getSessionGeneration(proposal.sessionId) !== proposal.generation))) {
      this.promptProposals.delete(token);
      await ctx.editMessageText('This prompt proposal is no longer active.',{reply_markup:{inline_keyboard:[]}});
      return;
    }
    if (proposal.source.from!.id !== ctx.from!.id) await this.deps.authorize(ctx.chat.id, proposal.source.from!.id);
    if (this.promptProposals.get(token) !== proposal) return;
    this.promptProposals.delete(token);
    await ctx.editMessageReplyMarkup({reply_markup:{inline_keyboard:[]}});
    if (this.deps.assignedId(ctx.chat.id) !== proposal.instanceId ||
        (!proposal.sessionId && proposal.folderFingerprint !== JSON.stringify(this.deps.folderSettings(ctx.chat.id))))
      throw new Error('The prompt proposal assignment or folder settings changed before execution.');
    if (session) {
      await this.submitSessionPrompt(proposal.source,session,proposal.content,proposal.skills,ctx, {skills:[...new Set([...(proposal.skills?.topicSkills ?? []), ...(proposal.skills?.names ?? [])])]});
    } else await this.deps.startSession(this.startRequest(proposal.source,{
      task:proposal.content,extensions:[],worktree:proposal.worktree ?? false,
      skills:{names:proposal.skills?.names ?? [],topicSkills:proposal.skills?.topicSkills ?? []},
      proposalMode:proposal.allMessagesArePrompts,
    }),undefined,ctx.from!.id);
    await ctx.editMessageText('Prompt approved.',{reply_markup:{inline_keyboard:[]}});
  }
  // Both callers authorize sender and administrator at action entry; only mutable
  // session identity and generation are checked again at the enqueue boundary.
  private async submitSessionPrompt(ctx: Context, session: TopicSession, content: PendingPromptContent, selected?: {key:PendingSkillKey;names:string[];topicSkills:string[]}, authority = ctx, preparation?: QueuedPreparation): Promise<boolean> {
    const epoch = this.admissionEpoch;
    const generation = this.deps.options.store.getSessionGeneration(session.id);
    this.deps.requireSessionAssignment(session);
    if (this.deps.stopped() || refreshTermination(this.deps.options.config) || epoch !== this.admissionEpoch)
      throw new Error('The service is stopping');
    this.deps.requireSessionAssignment(session);
    if (this.deps.options.store.getSessionGeneration(session.id) !== generation ||
        this.deps.options.store.getTopic({botId: this.deps.id(), destination: contextDestination(ctx)})?.id !== session.id ||
        this.deps.options.store.getSession(session.id)?.status !== 'open')
      throw new Error('The session changed before the prompt could run');
    const messageId = ctx.message!.message_id;
    this.deps.options.store.promptQueue.enqueue(session.id, messageId, ctx.from!.id, authority.from!.id, content, preparation, () => {
      for (const original of this.deps.albumContexts(ctx))
        if (original.message && original.message.message_id !== messageId)
          this.deps.options.store.recordPromptMessageAlias(session.id, messageId, original.message.message_id);
      if (selected) {
        this.deps.options.store.consumePendingSkills(selected.key,selected.names);
        if (selected.topicSkills.length) this.deps.options.store.clearNewTopicSkills(session.id);
      }
    });
    await this.deps.drainPrompts(session);
    return true;
  }
}
