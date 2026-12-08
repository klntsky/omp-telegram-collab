import type { Context, Bot } from 'grammy';
import type { TopicSession, HostBinding } from '../../shared/contracts.js';
import type { BotOptions } from '../bot.js';
import { sendTo, forwardTo } from '../telegram-destination.js';
import { topicDestination, type TopicDestination } from '../../shared/topic-destination.js';
import { codeHtml } from '../telegram-html.js';
import { constants } from 'node:fs';
import { access, opendir, realpath } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { configWritable, refreshTermination } from '../config.js';
import { SessionCapacityError } from '../runtime/types.js';
import type { PendingSkillKey } from '../store.js';
import type { TopicActivity } from './types.js';
import type { CapacityAdmission } from './capacity-admission.js';
import type { PromptOrigin, SessionStartRequest } from './session-start.js';

type AttachedSession = {hostId:string;sessionId:string;instanceId:number;cwd:string};

export interface TopicCreationDependencies {
  options: BotOptions;
  bot: Bot<Context>;
  id: number;
  readonly admissionEpoch: number;
  readonly stopped: boolean;
  capacity: CapacityAdmission;
  folderSettings(chatId: number): unknown;
  assignedId(chatId: number): number;
  chooseFolder(start: SessionStartRequest, authorityUserId?: number): Promise<string | undefined>;
  choosePromptPreset(input: {
    userId:number;destination:TopicDestination;instanceId:number;cwd:string;
    sessionId?:string;generation?:number;check():void;resume(name:string):Promise<void>;
  }): Promise<void>;
  replyPresetText(destination: TopicDestination, text: string, code?: boolean): Promise<void>;
  usersCanProposePrompts(chatId: number): boolean;
  allMessagesArePrompts(chatId: number): boolean;
  getIconIds(): Promise<Record<'running' | 'finished', string>>;
  createsTopicWorktrees(chatId: number): boolean;
  announce(session: TopicSession): Promise<void>;
  setTopicStatus(session: TopicSession, activity: TopicActivity): Promise<void>;
  refreshTopicStatus(session: TopicSession): Promise<void>;
  listen(session: TopicSession, binding?: HostBinding, beforeMutation?: () => Promise<void>): Promise<unknown>;
  drainPrompts(session: TopicSession): Promise<void>;
}

export class TopicCreation {
  constructor(private readonly dependencies: TopicCreationDependencies) {}

  // Action owners authorize the sender and acting administrator once. This owner
  // rechecks mutable assignment and service state, not permissions within that action.
  async startSession(request: SessionStartRequest, cwd?: string, authorityUserId?: number): Promise<void> {
    await this.start(request, cwd, authorityUserId);
  }

  async attachSession(origin: PromptOrigin, attached: AttachedSession, name?: string): Promise<void> {
    await this.start({
      origin, instanceId:attached.instanceId, target:{kind:'new',name},
      extensions:[], skills:{names:[],topicSkills:[]}, worktree:false,
    }, attached.cwd, undefined, attached);
  }

  private async start(request: SessionStartRequest, cwd?: string, authorityUserId?: number, attached?: AttachedSession): Promise<void> {
    const deps = this.dependencies;
    const {origin, instanceId, target, task, extensions, skills, worktree} = request;
    const {destination, userId, messageId} = origin;
    const chatId = destination.chatId;
    const actor = authorityUserId ?? userId;
    const manual = target.kind === 'existing';
    const epoch = deps.admissionEpoch;
    const folderFingerprint = JSON.stringify(deps.folderSettings(chatId));
    const automaticWorktree = !attached && !worktree &&
      !extensions.some(extension => extension.kind === 'worktree') && deps.createsTopicWorktrees(chatId);
    const check = () => {
      if (deps.stopped || refreshTermination(deps.options.config) || epoch !== deps.admissionEpoch)
        throw new Error('The service is stopping');
      if (deps.assignedId(chatId) !== instanceId)
        throw new Error('The group instance assignment changed');
      if (folderFingerprint !== JSON.stringify(deps.folderSettings(chatId)))
        throw new Error('Folder settings changed before execution. Send the command again.');
      if (request.proposalMode !== undefined &&
          (!deps.usersCanProposePrompts(chatId) || deps.allMessagesArePrompts(chatId) !== request.proposalMode))
        throw new Error('This prompt proposal is no longer active.');
    };
    check();
    if (manual && deps.options.store.getTopic({botId:deps.id,destination:topicDestination(chatId,target.threadId)})) return;
    if (cwd === undefined) {
      cwd = await deps.chooseFolder(request,manual ? undefined : authorityUserId);
      if (cwd === undefined) return;
    }
    check();
    if (!attached && (!manual || automaticWorktree) && authorityUserId === undefined)
      throw new Error(manual ? 'Administrator access changed before worktree creation.' : 'Administrator access changed before topic creation.');
    await (await opendir(cwd)).close();
    await access(cwd,constants.R_OK | constants.X_OK);
    if (await realpath(cwd) !== cwd) throw new Error('Managed working directory identity changed');
    if (extensions.some(extension => extension.kind === 'model-preset' && extension.name === undefined)) {
      await deps.choosePromptPreset({
        userId:actor,destination,instanceId,cwd,check,
        resume:name => {
          check();
          return this.startSession({...request,extensions:extensions.map(extension =>
            extension.kind === 'model-preset' && extension.name === undefined ? {...extension,name} : extension)},cwd,authorityUserId);
        },
      });
      return;
    }
    if (extensions.some(extension => extension.kind === 'model-preset')) {
      const names = await deps.options.runtime.availableModelPresets(instanceId,cwd);
      for (const extension of extensions) {
        if (extension.kind === 'model-preset' && (extension.name === undefined || !names.includes(extension.name))) {
          await deps.replyPresetText(destination,`Unknown model preset: ${extension.name}. Available presets: ${names.join(', ') || '(none)'}\nPlease refine your request with an available preset.`);
          return;
        }
      }
    }
    const taskSkills = task !== undefined && !worktree
      ? [...new Set([...skills.topicSkills,...skills.names,...extensions.flatMap(extension => extension.kind === 'skill' ? [extension.name] : [])])] : [];
    if (!attached && taskSkills.length) {
      const available = await deps.options.runtime.listSkills(instanceId,undefined,undefined,cwd);
      const missing = taskSkills.filter(name => !available.some(skill => skill.name === name));
      if (missing.length) throw new Error(`Skills are no longer available: ${missing.map(name => `/skill:${name}`).join(', ')}. Use /skills clear for explicit selections. Restore a missing topic-default skill, or create a new topic after changing the forum default.`);
    }
    const preparations = extensions.filter(extension => extension.kind !== 'skill');
    let reservation: {bind(id:string):void;release():void} | undefined;
    if (!manual && !attached && request.proposalMode === undefined && extensions.length) {
      try {
        reservation = await deps.options.runtime.reserveSession(undefined,async () => check());
      } catch (error) {
        if (!(error instanceof SessionCapacityError)) throw error;
        check();
        if (!(deps.options.configWritable?.() ?? configWritable(deps.options.config.configPath))) {
          await sendTo(deps.bot.api,destination,`${error.message}\nConfiguration is read-only; ask the local operator to increase the configured capacity.`);
          return;
        }
        const token = randomBytes(16).toString('base64url');
        deps.capacity.pruneExpired();
        const message = await sendTo(deps.bot.api,destination,`OMP session limit reached (${error.limit}). Increase shared capacity to ${error.limit * 2} and execute this command?`,{
          reply_markup:{inline_keyboard:[[
            {text:'Approve',callback_data:`capacity:approve:${token}`},
            {text:'Cancel',callback_data:`capacity:cancel:${token}`},
          ]]},
        });
        check();
        deps.capacity.set(token,{
          sessionId:'',chatId,threadId:destination.kind === 'topic' ? destination.threadId : 1,
          messageId:message.message_id,limit:error.limit,expires:Date.now()+300000,
          command:{request,cwd,epoch,folderFingerprint},
        });
        setTimeout(() => deps.capacity.delete(token),300000).unref();
        return;
      }
    }
    try {
      check();
      const title = (target.name ?? task?.text.replace(/(?:^|\s)\/skill:[^\s]+/g,' ') ?? '')
        .replace(/\s+/g,' ').trim().slice(0,128) || 'OMP session';
      let threadId: number;
      if (target.kind === 'existing') {
        threadId = target.threadId;
        if (deps.options.store.getTopic({botId:deps.id,destination:topicDestination(chatId,threadId)})) return;
      } else {
        const icon = task !== undefined && !worktree ? (await deps.getIconIds()).running : undefined;
        check();
        const topic = await deps.bot.api.createForumTopic(chatId,title,icon ? {icon_custom_emoji_id:icon} : {});
        threadId = topic.message_thread_id;
        check();
      }
      const skillKey: PendingSkillKey = {botId:deps.id,destination,userId};
      const session = deps.options.store.createSession(
        {botId:deps.id,chatId,threadId,instanceId,cwd},title,
        attached ? {kind:'attached',instanceId:attached.hostId,sessionId:attached.sessionId} : {kind:'managed'},
        {
          preparation:'topic',
          onAdmitted:!worktree && task !== undefined
            ? () => deps.options.store.consumePendingSkills(skillKey,skills.names) : undefined,
          prompt:!worktree && (task !== undefined || automaticWorktree || preparations.length)
            ? {messageId,userId,authorityUserId:actor,content:task ?? {text:''},
                preparation:{automaticWorktree,extensions:preparations}} : undefined,
        },
      );
      try {
        reservation?.bind(session.id);
        if (worktree) {
          const text = await deps.options.runtime.worktree(session,task?.text || undefined);
          deps.options.store.setSessionCwd(session.id,session.cwd);
          await sendTo(deps.bot.api,topicDestination(chatId,threadId),`🌳 ${codeHtml(text)}`,{parse_mode:'HTML'});
          const destinationKey = {...skillKey,destination:topicDestination(chatId,threadId)};
          for (const skill of deps.options.store.getPendingSkills(skillKey))
            deps.options.store.addPendingSkill(destinationKey,skill);
          deps.options.store.clearPendingSkills(skillKey);
        }
        if (!attached && (task === undefined || worktree) && skills.topicSkills.length)
          deps.options.store.setNewTopicSkills(session.id,skills.topicSkills);
        if (task !== undefined && !worktree)
          for (const id of origin.messageIds)
            if (id !== messageId) deps.options.store.recordPromptMessageAlias(session.id,messageId,id);
        if (!manual) {
          await sendTo(deps.bot.api,destination,`Topic created: https://t.me/c/${String(chatId).replace(/^-100/,'')}/${threadId}`,{
            reply_parameters:{message_id:messageId,allow_sending_without_reply:true},
            link_preview_options:{is_disabled:true},
          });
        }
        await deps.announce(session);
        if (!manual) {
          const topic = topicDestination(chatId,threadId);
          if (task !== undefined && !worktree) {
            if (origin.quoteMessageId !== undefined) await forwardTo(deps.bot.api,topic,chatId,origin.quoteMessageId);
            for (const id of origin.messageIds) {
              const forwarded = await forwardTo(deps.bot.api,topic,chatId,id);
              deps.options.store.recordPromptMessageAlias(session.id,messageId,forwarded.message_id);
            }
          }
          await deps.setTopicStatus(session,task !== undefined && !worktree ? 'running' : 'unknown');
          if (!deps.options.store.promptQueue.has(session.id)) await deps.listen(session);
        } else await deps.refreshTopicStatus(session);
      } finally {
        deps.options.store.finishSessionPreparation(session.id);
      }
      await deps.drainPrompts(session);
    } finally {
      reservation?.release();
    }
  }
}
