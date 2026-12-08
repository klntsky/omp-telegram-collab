import { capturePromptOrigin } from './session-start.js';
import type { TopicCreation } from './topic-creation.js';
import { logEvent } from '../logging.js';
import type { Bot, Context } from 'grammy';
import type { TopicSession } from '../../shared/contracts.js';
import type { InputIntent } from '../telegram-input.js';
import type { TelegramDelivery } from '../telegram-delivery.js';
import type { KnownTopicActivity, SessionMetadataOwner, SessionObservation, TopicTitleSource, TopicMetadata } from './types.js';
import type { BotOptions } from '../bot.js';
import type { MessageContext } from './input-router.js';
import type { TopicDestination } from '../../shared/topic-destination.js';
import { refreshTermination } from '../config.js';



export interface InputLifecycleDependencies {
  applySessionTitle(session: TopicSession): Promise<void>;
  assignedId(chatId: number): number;
  authorize(chatId: number, userId: number, statusOnly?: boolean): Promise<void>;
  bot: Bot<Context>;
  startSession: TopicCreation['startSession'];
  closedSessions: Map<string, { generation: number; settled: boolean; pending?: Promise<void>; }>;
  createsTopicWorktrees(chatId: number): boolean;
  currentAdmin(ctx: Context): Promise<boolean>;
  defaultNewTopicSkills(chatId: number): string[];
  delivery: TelegramDelivery;
  dropListener(id: string, reason?: string): void;
  getIconIds(): Promise<Record<KnownTopicActivity, string>>;
  readonly id: number;
  metadataOwners: Map<string, SessionMetadataOwner>;
  config: BotOptions['config'];
  store: BotOptions['store'];
  offerWorktreeCleanup(session: TopicSession): Promise<void>;
  projectTopicTitle(session: TopicSession, title: string, active: () => boolean): Promise<void>;
  runBackground(phase: string, operation: (signal: AbortSignal) => Promise<void>, signal?: AbortSignal): Promise<void>;
  sessionAssigned(session: TopicSession): boolean;
  invalidateSession(sessionId: string, reason?: string): void;
  sessionObservation(id: string): SessionObservation;
  readonly stopped: boolean;
  stripTopicStatus(session: TopicSession, title: string): string;
  titleSource(session: TopicSession): TopicTitleSource;
  topicIconValue(session: TopicSession, ids: Record<KnownTopicActivity, string>): string | undefined;
  topicMetadata(session: TopicSession): TopicMetadata;
  windDownClosedSession(session: TopicSession): Promise<void>;
}

export async function routeLifecycle(deps: InputLifecycleDependencies, ctx: MessageContext, intent: InputIntent, session: TopicSession | undefined, destination: TopicDestination, detached: boolean): Promise<boolean> {
  const message = ctx.message;
  const topicLifecycle = intent.kind === 'event';
    if (detached && topicLifecycle) return true;
    if (message.forum_topic_created && destination.kind === 'topic') {
      if (!session) {
        const title = message.forum_topic_created.name;
        const defaultSkills = deps.defaultNewTopicSkills(ctx.chat.id);
        await deps.authorize(ctx.chat.id,ctx.from!.id);
        const authorityUserId = deps.createsTopicWorktrees(ctx.chat.id) && await deps.currentAdmin(ctx) ? ctx.from!.id : undefined;
        await deps.startSession({
          origin:capturePromptOrigin(ctx),instanceId:deps.assignedId(ctx.chat.id),
          target:{kind:'existing',threadId:destination.threadId,name:title},
          extensions:[],skills:{names:[],topicSkills:defaultSkills},worktree:false,
        },undefined,authorityUserId);
      }
      return true;
    }
    if (session && message.forum_topic_edited) {
      const edited = message.forum_topic_edited;
      const attributable = ctx.from !== undefined && !ctx.from.is_bot && !message.sender_chat;
      const metadata = deps.topicMetadata(session);
      if (attributable) {
        if (edited.name !== undefined) {
          const title = deps.stripTopicStatus(session, edited.name);
          const source = deps.titleSource(session);
          source.humanTitle = title;
          const prefix =
            [deps.store.getTopicTitlePrefix(session.id) ?? '', ...source.prefixes].find(
              (candidate) => candidate !== '' && edited.name?.startsWith(`${candidate} `),
            ) ?? '';
          deps.store.setTopicTitle(session.id, edited.name, prefix);
          deps.store.setPendingSessionTitle(session.id, title);
          const revision = ++source.revision;
          const generation = deps.store.getSessionGeneration(session.id);
          await deps.projectTopicTitle(
            session,
            title,
            () =>
              !deps.stopped &&
              !refreshTermination(deps.config) &&
              deps.sessionAssigned(session) &&
              deps.store.getSession(session.id)?.status === 'open' &&
              deps.store.getSessionGeneration(session.id) === generation &&
              source.revision === revision,
          );
          void metadata.name.observe(edited.name);
          void deps.applySessionTitle(session).catch((error) => {
            if (deps.stopped || deps.config.terminated || !deps.sessionAssigned(session)) return;
            logEvent('warn', 'could-not-synchronize-session-title', {botId: session.botId, sessionId: session.id, chatId: session.chatId, threadId: session.threadId, message: `Could not synchronize session title (${session.id}).`, error});
            deps.sessionObservation(session.id).failure = {
              operation: 'Topic title synchronization',
              at: Date.now(),
              error,
            };
          });
        }
        if (edited.icon_custom_emoji_id !== undefined) {
          const value = edited.icon_custom_emoji_id;
          void metadata.icon.publish(undefined);
          void deps.getIconIds()
            .then((ids) => {
              if (
                deps.stopped ||
                deps.config.terminated ||
                deps.metadataOwners.get(session.id)?.metadata !== metadata ||
                !deps.sessionAssigned(session) ||
                deps.store.getSessionGeneration(session.id) !== metadata.generation
              )
                return;
              if (value !== ids.running) deps.store.setTopicFinishIcon(session.id, value);
              const target = deps.topicIconValue(session, ids);
              if (target !== undefined) void metadata.icon.publish(target);
              void metadata.icon.observe(value);
            })
            .catch((error) => {
              if (!deps.stopped && !deps.config.terminated &&
                  deps.metadataOwners.get(session.id)?.metadata === metadata &&
                  deps.sessionAssigned(session) &&
                  deps.store.getSessionGeneration(session.id) === metadata.generation) {
                logEvent('warn', 'could-not-synchronize-topic-icon', {botId: session.botId, sessionId: session.id, chatId: session.chatId, threadId: session.threadId, message: `Could not synchronize topic icon (${session.id}).`, error});
                deps.sessionObservation(session.id).failure = {
                  operation: 'Topic icon synchronization',
                  at: Date.now(),
                  error,
                };
              }
            });
        }
      } else {
        if (edited.name !== undefined) void metadata.name.observe(edited.name);
        if (edited.icon_custom_emoji_id !== undefined)
          void metadata.icon.observe(edited.icon_custom_emoji_id);
      }
      if (
        ctx.from?.id === deps.id &&
        (edited.icon_custom_emoji_id !== undefined || edited.name !== undefined)
      ) {
        await deps.delivery
          .run(
            ctx.chat.id,
            () => deps.bot.api.deleteMessage(ctx.chat!.id, message.message_id),
            () => !deps.stopped && deps.sessionAssigned(session),
          )
          .catch((error) => {
            logEvent('warn', 'could-not-delete-topic-edit-notice', {botId: session.botId, sessionId: session.id, chatId: session.chatId, threadId: session.threadId, messageId: message.message_id, message: `Could not delete topic edit notice (${session.id}, https://t.me/c/${String(session.chatId).replace(/^-100/, '')}/${message.message_id}).`, error});
          });
      }
      return true;
    }
    if (session && 'forum_topic_closed' in message) {
      if (deps.store.getSession(session.id)?.status !== 'closed') {
        deps.store.updateSession(session.id, { status: 'closed' });
        deps.store.advanceSessionGeneration(session.id);
      }
      deps.store.promptQueue.cancel(session.id);
      deps.invalidateSession(session.id, 'This topic is closed. Reopen it explicitly to connect.');
      deps.dropListener(session.id);
      void deps.runBackground(`close:${session.id}`, async () => {
        await deps.windDownClosedSession(session);
        await deps.offerWorktreeCleanup(session);
      });
      return true;
    }
    if (session && 'forum_topic_reopened' in message) {
      deps.store.updateSession(session.id, { status: 'open' });
      deps.closedSessions.delete(session.id);
      return true;
    }
  return false;
}
