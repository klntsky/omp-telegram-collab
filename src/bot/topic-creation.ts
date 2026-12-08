import type { FolderContinuation } from './folder-requests.js';
import type { Context, Bot } from 'grammy';
import type { TopicSession, PendingPromptContent, HostBinding } from '../../shared/contracts.js';
import type { BotOptions } from '../bot.js';
import { contextDestination, replyTo, sendTo, forwardTo } from '../telegram-destination.js';
import { topicDestination } from '../../shared/topic-destination.js';
import { codeHtml } from '../telegram-html.js';
import { constants } from 'node:fs';
import { access, opendir, realpath } from 'node:fs/promises';
import { refreshTermination } from '../config.js';
import type { PromptExtension } from '../telegram-commands.js';
import type { PendingSkillKey } from '../store.js';
import type { TopicActivity } from './types.js';
export interface TopicCreationDependencies {
  options: BotOptions;
  bot: Bot<Context>;
  id: number;
  readonly admissionEpoch: number;
  readonly stopped: boolean;
  authorize(chatId: number, userId: number): Promise<unknown>;
  currentAdmin(ctx: Context): Promise<boolean>;
  folderSettings(chatId: number): unknown;
  assignedId(chatId: number): number;
  assignedCwd(chatId: number): string;
  chooseFolder(source: Context, authority: Context | undefined, continuation: FolderContinuation): Promise<boolean>;
  getIconIds(): Promise<Record<'running' | 'finished', string>>;
  createsTopicWorktrees(chatId: number): boolean;
  skillKey(ctx: Context): PendingSkillKey;
  defaultNewTopicSkills(chatId: number): string[];
  albumContexts(ctx: Context): readonly Context[];
  announce(session: TopicSession): Promise<void>;
  setTopicStatus(session: TopicSession, activity: TopicActivity): Promise<void>;
  listen(session: TopicSession, binding?: HostBinding, beforeMutation?: () => Promise<void>): Promise<unknown>;
  drainPrompts(session: TopicSession): Promise<void>;
}

export class TopicCreation {
  constructor(private readonly dependencies: TopicCreationDependencies) {}
  async newSession(
    ctx: Context,
    task?: PendingPromptContent,
    attached?: { hostId: string; sessionId: string; instanceId: number; cwd: string },
    name?: string,
    accepted?: {key:PendingSkillKey;names:readonly string[]},
    worktree = false,
    authority = ctx,
    extensions: readonly PromptExtension[] = [],
    reservation?: {bind(id: string): void},
    cwd?: string,
    proposedSkills?: {names:string[];topicSkills:string[]},
  ): Promise<void> {
    await this.dependencies.authorize(ctx.chat!.id, ctx.from!.id);
    proposedSkills ??= {names: [], topicSkills: this.dependencies.defaultNewTopicSkills(ctx.chat!.id)};
    const folderFingerprint = JSON.stringify(this.dependencies.folderSettings(ctx.chat!.id));
    const epoch = this.dependencies.admissionEpoch;
    const instanceId = this.dependencies.assignedId(ctx.chat!.id);
    if (attached && attached.instanceId !== instanceId)
      throw new Error('The group instance assignment changed');
    if (worktree && attached) throw new Error('Attached sessions cannot create managed worktrees');
    if (this.dependencies.assignedId(ctx.chat!.id) !== instanceId)
      throw new Error('The group instance assignment changed');
    if (!attached && cwd === undefined && await this.dependencies.chooseFolder(ctx,authority,{kind:'topic',task,name,accepted,worktree,extensions,skills:proposedSkills})) return;
    if (!attached && !worktree && task !== undefined && proposedSkills) {
      const names = [...new Set([...proposedSkills.names,...proposedSkills.topicSkills])];
      if (names.length) {
        const available = await this.dependencies.options.runtime.listSkills(instanceId, undefined, undefined, cwd);
        const missing = names.filter(name => !available.some(skill => skill.name === name));
        if (missing.length) throw new Error(`Skills are no longer available: ${missing.join(', ')}`);
      }
    }
    const title =
      (name ?? task?.text.replace(/(?:^|\s)\/skill:[^\s]+/g, ' ') ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 128) || 'OMP session';
    const initialIcon =
      task !== undefined && !worktree ? (await this.dependencies.getIconIds()).running : undefined;
    if (cwd !== undefined) {
      await (await opendir(cwd)).close();
      await access(cwd,constants.R_OK | constants.X_OK);
      if (await realpath(cwd) !== cwd) throw new Error('Managed working directory identity changed');
    }
    if (!(await this.dependencies.currentAdmin(authority)))
      throw new Error('Administrator access changed before topic creation.');
    if (this.dependencies.stopped || refreshTermination(this.dependencies.options.config) ||
        epoch !== this.dependencies.admissionEpoch ||
        this.dependencies.assignedId(ctx.chat!.id) !== instanceId ||
        folderFingerprint !== JSON.stringify(this.dependencies.folderSettings(ctx.chat!.id)))
      throw new Error('Folder settings, assignment, or service state changed before topic creation.');
    const topic = await this.dependencies.bot.api.createForumTopic(
      ctx.chat!.id,
      title,
      initialIcon ? { icon_custom_emoji_id: initialIcon } : {},
    );
    if (this.dependencies.assignedId(ctx.chat!.id) !== instanceId)
      throw new Error('The group instance assignment changed');
    if (epoch !== this.dependencies.admissionEpoch || folderFingerprint !== JSON.stringify(this.dependencies.folderSettings(ctx.chat!.id)))
      throw new Error('Folder settings changed during topic creation. Send the command again.');
    const automaticWorktree = !attached && !worktree && !extensions.some(extension => extension.kind === 'worktree') && this.dependencies.createsTopicWorktrees(ctx.chat!.id);
    const session = this.dependencies.options.store.createSession(
      { botId: this.dependencies.id, chatId: ctx.chat!.id, threadId: topic.message_thread_id, instanceId, cwd: attached?.cwd ?? cwd ?? this.dependencies.assignedCwd(ctx.chat!.id) },
      title,
      attached
        ? { kind: 'attached', instanceId: attached.hostId, sessionId: attached.sessionId }
        : { kind: 'managed' },
      {
        preparation: 'topic',
        onAdmitted: !worktree && task !== undefined && accepted ? () => {
          const store = this.dependencies.options.store;
          const remaining = store.getPendingSkills(accepted.key).filter(name => !accepted.names.includes(name));
          store.clearPendingSkills(accepted.key);
          for (const name of remaining) store.addPendingSkill(accepted.key,name);
        } : undefined,
        prompt: !worktree && (task !== undefined || automaticWorktree || extensions.length)
          ? {
              messageId: ctx.message!.message_id,
              userId: ctx.from!.id,
              authorityUserId: authority.from!.id,
              content: task ?? { text: '' },
              preparation: { automaticWorktree, extensions: [...extensions] },
            }
          : undefined,
      },
    );
    try {
      reservation?.bind(session.id);
      if (worktree) {
        const text = await this.dependencies.options.runtime.worktree(session, task?.text || undefined);
        this.dependencies.options.store.setSessionCwd(session.id, session.cwd);
        task = undefined;
        await replyTo(ctx, topicDestination(session.chatId, session.threadId), `🌳 ${codeHtml(text)}`, { parse_mode: 'HTML' });
      }
      if (worktree) {
        const sourceKey = this.dependencies.skillKey(ctx);
        const destinationKey = {
          ...sourceKey,
          destination: topicDestination(session.chatId, session.threadId),
        };
        for (const skill of this.dependencies.options.store.getPendingSkills(sourceKey))
          this.dependencies.options.store.addPendingSkill(destinationKey, skill);
        this.dependencies.options.store.clearPendingSkills(sourceKey);
      }
      if (!attached && task === undefined && proposedSkills.topicSkills.length)
        this.dependencies.options.store.setNewTopicSkills(session.id, proposedSkills.topicSkills);
      if (task !== undefined && ctx.message)
        for (const original of this.dependencies.albumContexts(ctx))
          if (original.message && original.message.message_id !== ctx.message.message_id)
            this.dependencies.options.store.recordPromptMessageAlias(session.id, ctx.message.message_id, original.message.message_id);
      await replyTo(
        ctx,
        contextDestination(ctx),
        `Topic created: https://t.me/c/${String(session.chatId).replace(/^-100/, '')}/${session.threadId}`,
        {
          reply_parameters: {
            message_id: ctx.message!.message_id,
            allow_sending_without_reply: true,
          },
          link_preview_options: { is_disabled: true },
        },
      );
      await this.dependencies.announce(session);
      const source = ctx.message;
      const reply = source?.reply_to_message;
      // Topic-creation replies are routing metadata, not forwardable context.
      // TDLib rejects service content in MessageContent.cpp::can_forward_message_content:
      // https://github.com/tdlib/td/blob/master/td/telegram/MessageContent.cpp
      if (task !== undefined && reply && !reply.forum_topic_created && reply.message_id !== source?.message_thread_id) {
        await forwardTo(
          this.dependencies.bot.api,
          topicDestination(session.chatId, session.threadId),
          ctx.chat!.id,
          reply.message_id,
        );
      }
      if (task !== undefined)
        for (const original of this.dependencies.albumContexts(ctx)) {
          if (!original.message) continue;
          const forwarded = await forwardTo(
            this.dependencies.bot.api,
            topicDestination(session.chatId, session.threadId),
            ctx.chat!.id,
            original.message.message_id,
          );
          this.dependencies.options.store.recordPromptMessageAlias(session.id, source!.message_id, forwarded.message_id);
        }
      await this.dependencies.setTopicStatus(session, task !== undefined ? 'running' : 'unknown');
      if (!this.dependencies.options.store.promptQueue.has(session.id)) await this.dependencies.listen(session);
    } finally {
      this.dependencies.options.store.finishSessionPreparation(session.id);
    }
    await this.dependencies.drainPrompts(session);
  }
}
