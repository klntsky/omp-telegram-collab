import type { Context } from 'grammy';
import type { PendingPromptContent } from '../../shared/contracts.js';
import type { TopicDestination } from '../../shared/topic-destination.js';
import type { PromptExtension } from '../telegram-commands.js';
import { contextDestination } from '../telegram-destination.js';

export interface PromptOrigin {
  destination: TopicDestination;
  userId: number;
  messageId: number;
  messageIds: number[];
  quoteMessageId?: number;
}

// The prompt queue requires a registered session. Folder waits retain plain intent
// until registration instead of creating placeholder bindings or a second executor.
// The task already contains its frozen skill directives: resumption must not rebuild
// it from mutable selections or prefix those directives a second time.
export interface SessionStartRequest {
  origin: PromptOrigin;
  instanceId: number;
  target: {kind:'new';name?:string} | {kind:'existing';threadId:number;name:string};
  task?: PendingPromptContent;
  extensions: readonly PromptExtension[];
  skills: {names:string[];topicSkills:string[]};
  worktree: boolean;
  proposalMode?: boolean;
}

export function capturePromptOrigin(source: Context, album: readonly Context[] = [source]): PromptOrigin {
  const message = source.message!;
  const reply = message.reply_to_message;
  return {
    destination: contextDestination(source), userId: source.from!.id, messageId: message.message_id,
    messageIds: album.flatMap(ctx => ctx.message ? [ctx.message.message_id] : []),
    // Topic-creation replies are routing metadata, not forwardable context.
    // https://github.com/tdlib/td/blob/master/td/telegram/MessageContent.cpp (can_forward_message_content)
    quoteMessageId: reply && !reply.forum_topic_created && reply.message_id !== message.message_thread_id
      ? reply.message_id : undefined,
  };
}
