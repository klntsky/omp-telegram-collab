import assert from 'node:assert/strict';
import { InputMedia, type Message } from '@mtcute/node';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store } from '../../../src/store.js';
import type { OmpRuntime } from '../../../src/runtime.js';
import type { TopicSession } from '../../../shared/contracts.js';
import type { TelegramTestUser } from './telegram-user.js';
import type { TelegramTestBot, TelegramTestForum } from './telegram-resources.js';

export interface TelegramWorkflow {
  apiCalls: { method: string; payload: unknown; result: unknown }[];
  telegram: { bot: TelegramTestBot; forum: TelegramTestForum; user: TelegramTestUser };
  omp: { step<T>(name: string, action: () => Promise<T>): Promise<T> };
  store: Pick<Store, 'isEnrolled'>;
  send(text: string, threadId?: number): Promise<Message>;
  waitForCondition(predicate: () => boolean | Promise<boolean>, phase?: string, timeoutMs?: number): Promise<void>;
  sendAndWait(text: string, threadId?: number): Promise<Message>;
  waitForMessageHandled(messageId: number): Promise<void>;
}
export interface TelegramPanel {
  kind: '/settings' | '/skills' | '/modelpreset' | 'question' | 'folder' | 'worktree-cleanup';
  messageId: number;
  buttons: string[];
}

const replyMarkup = z.object({
  inline_keyboard: z.array(z.array(z.object({ callback_data: z.string().optional() }))),
});
const panelCall = z.object({
  method: z.enum(['sendMessage', 'editMessageText', 'editMessageReplyMarkup']),
  payload: z.object({ message_thread_id: z.number().optional(), reply_markup: replyMarkup }),
  result: z.object({ ok: z.literal(true), result: z.object({ message_id: z.number(), message_thread_id: z.number().optional() }) }),
});

export function deliveredMessageLinks(
  calls: TelegramWorkflow['apiCalls'],
  threadId: number,
): URL[] {
  const message = z.object({
    ok: z.literal(true),
    result: z.object({
      message_thread_id: z.number(),
      text: z.string(),
      entities: z.array(z.object({
        type: z.string(), offset: z.number(), length: z.number(), url: z.string().optional(),
      })).optional(),
    }),
  });
  return calls.flatMap(call => {
    const parsed = message.safeParse(call.result);
    if (!parsed.success || parsed.data.result.message_thread_id !== threadId) return [];
    const result = parsed.data.result;
    return (result.entities ?? []).flatMap(entity => {
      if (entity.type === 'text_link' && entity.url) return [new URL(entity.url)];
      if (entity.type === 'url') return [new URL(result.text.slice(entity.offset, entity.offset + entity.length))];
      return [];
    });
  });
}

export async function enrollForum(app: TelegramWorkflow): Promise<void> {
  await app.omp.step('telegram.enroll', async () => {
    await app.sendAndWait('/setup');
    await app.waitForCondition(() => app.store.isEnrolled(app.telegram.bot.id, app.telegram.forum.chatId));
  });
}

export async function createManagedTopic(
  app: TelegramWorkflow & { store: Pick<Store, 'isEnrolled' | 'listSessions'> },
): Promise<TopicSession> {
  const existingIds = new Set(app.store.listSessions().map(session => session.id));
  const topic = await app.telegram.user.client.createForumTopic({
    chatId: app.telegram.forum.chat, title: 'E2E workflow',
  });
  await app.waitForMessageHandled(topic.id);
  const created = app.store.listSessions().filter(session =>
    !existingIds.has(session.id) &&
    session.botId === app.telegram.bot.id &&
    session.chatId === app.telegram.forum.chatId &&
    session.runtime.kind === 'managed',
  );
  assert.equal(created.length, 1, 'Telegram topic creation must register exactly one new managed session in the enrolled forum');
  return created[0]!;
}

export async function openPanel(app: TelegramWorkflow, command: '/settings' | '/skills' | '/modelpreset', threadId?: number): Promise<TelegramPanel> {
  const start = app.apiCalls.length;
  await app.sendAndWait(command, threadId);
  return waitForPanel(app, command, command === '/skills' ? 'skills:add:' : command === '/modelpreset' ? 'preset:' : 'settings:', start, threadId);
}

export function deliveredPanels(calls: TelegramWorkflow['apiCalls'], kind: TelegramPanel['kind'], prefix: string, threadId?: number): TelegramPanel[] {
  return calls.flatMap(call => {
    const parsed = panelCall.safeParse(call);
    if (!parsed.success ||
        (parsed.data.result.result.message_thread_id ?? parsed.data.payload.message_thread_id ?? 1) !== (threadId ?? 1)) return [];
    const buttons = parsed.data.payload.reply_markup.inline_keyboard.flat().flatMap(button => button.callback_data ? [button.callback_data] : []);
    return buttons.some(data => data.startsWith(prefix))
      ? [{ kind, messageId: parsed.data.result.result.message_id, buttons }]
      : [];
  });
}

export async function waitForPanel(app: TelegramWorkflow, kind: TelegramPanel['kind'], prefix: string, start: number, threadId?: number): Promise<TelegramPanel> {
  let panel: TelegramPanel | undefined;
  await app.waitForCondition(() => {
    panel = deliveredPanels(app.apiCalls.slice(start), kind, prefix, threadId)[0];
    return panel !== undefined;
  });
  return panel!;
}

export async function submitCallback(app: TelegramWorkflow, panel: TelegramPanel, data: string | Uint8Array, client = app.telegram.user.client): Promise<void> {
  await client.getCallbackAnswer({
    chatId: app.telegram.forum.chatId, message: panel.messageId, data,
  });
}

export async function waitForPanelRetired(app: TelegramWorkflow, panel: TelegramPanel, start: number): Promise<void> {
  await app.waitForCondition(() => app.apiCalls.slice(start).some(call => {
    const parsed = panelCall.safeParse(call);
    return parsed.success && parsed.data.method === 'editMessageText' &&
      parsed.data.result.result.message_id === panel.messageId &&
      parsed.data.payload.reply_markup.inline_keyboard.length === 0;
  }));
}

export async function clickPanel(app: TelegramWorkflow, panel: TelegramPanel, index: number, waitForEdit = true, client = app.telegram.user.client): Promise<void> {
  const start = app.apiCalls.length;
  const [message] = await client.getMessages(app.telegram.forum.chatId, [panel.messageId]);
  const markup = message?.raw._ === 'message' ? message.raw.replyMarkup : undefined;
  if (markup?._ !== 'replyInlineMarkup') throw new Error(`Telegram message ${panel.messageId} has no callback keyboard`);
  const buttons = markup.rows.flatMap(row => row.buttons.flatMap(button =>
    button.type._ === 'inlineButtonTypeCallback' ? [button.type.data] : []));
  const data = buttons.at(index)!;
  assert.ok(data, `Telegram message ${panel.messageId} has no callback at index ${index}`);
  await submitCallback(app, panel, data, client);
  if (!waitForEdit || (panel.kind !== '/settings' && panel.kind !== '/modelpreset') || index === -1) return;
  const editedPanel = z.object({ message_id: z.literal(panel.messageId), reply_markup: replyMarkup });
  await app.waitForCondition(() => {
    for (const call of app.apiCalls.slice(start)) {
      if (call.method !== 'editMessageText') continue;
      const parsed = editedPanel.safeParse(call.payload);
      if (parsed.success) {
        panel.buttons = parsed.data.reply_markup.inline_keyboard.flat().flatMap(button => button.callback_data ? [button.callback_data] : []);
        return true;
      }
    }
    return false;
  });
}

export async function chooseSettingsAction(
  app: TelegramWorkflow & { store: Pick<Store, 'isEnrolled' | 'db'> },
  panel: TelegramPanel,
  wanted: Record<string, unknown>,
  waitForEdit = true,
): Promise<void> {
  const token = panel.buttons[0]!.split(':')[1]!;
  const stored = app.store.db.prepare('SELECT panel FROM settings_panels WHERE bot_id=? AND token=?')
    .get(app.telegram.bot.id, token) as { panel: string };
  const state = JSON.parse(stored.panel) as { choices: Record<string, unknown>[] };
  const index = state.choices.findIndex(action => Object.entries(wanted).every(([key, value]) => action[key] === value));
  assert.ok(index >= 0, `Missing settings action: ${JSON.stringify(wanted)}`);
  await clickPanel(app, panel, index, waitForEdit);
}

export async function setDefaultWorktrees(
  app: TelegramWorkflow & { store: Pick<Store, 'isEnrolled' | 'db'> },
  panel: TelegramPanel,
  value: boolean,
): Promise<void> {
  const token = panel.buttons[0]!.split(':')[1]!;
  const stored = app.store.db.prepare('SELECT panel FROM settings_panels WHERE bot_id=? AND token=?')
    .get(app.telegram.bot.id, token) as { panel: string };
  const state = JSON.parse(stored.panel) as { choices: { kind: string }[] };
  if (!state.choices.some(action => action.kind === 'worktrees'))
    await chooseSettingsAction(app, panel, { kind: 'page', page: 'worktrees' });
  await chooseSettingsAction(app, panel, { kind: 'worktrees', folder: undefined, value });
}

export function sendPhoto(app: TelegramWorkflow, threadId: number, caption: string, base64: string) {
  const image = InputMedia.photo(Buffer.from(base64, 'base64'));
  return app.omp.step('telegram.user.send-photo', () => app.telegram.user.client.sendMedia(
    app.telegram.forum.chat, image, { threadId, caption },
  ));
}

export function sendDocument(app: TelegramWorkflow, fileName: string, bytes: Buffer, options: {
  threadId?: number; caption?: string; mimeType?: string;
} = {}) {
  const document = InputMedia.document(bytes, { fileName, fileMime: options.mimeType ?? 'application/octet-stream' });
  return app.omp.step('telegram.user.send-document', () => app.telegram.user.client.sendMedia(
    app.telegram.forum.chat, document, { threadId: options.threadId, caption: options.caption },
  ));
}

export function sendDocumentAlbum(app: TelegramWorkflow, threadId: number, caption: string | readonly string[], files: readonly {name:string;bytes:Buffer}[]) {
  const media = files.map((file, index) => ({
    ...InputMedia.document(file.bytes, {fileName:file.name, fileMime:'text/plain'}),
    ...(typeof caption === 'string' ? index === 0 ? {caption} : {} : {caption:caption[index]}),
  }));
  return app.omp.step('telegram.user.send-document-album', () =>
    app.telegram.user.client.sendMediaGroup(app.telegram.forum.chat, media, {threadId}));
}

export async function replyText(app: TelegramWorkflow, messageId: number, threadId: number, text: string): Promise<Message> {
  const sent = await app.telegram.user.client.sendText(app.telegram.forum.chat, text, { replyTo: messageId, threadId });
  await app.waitForMessageHandled(sent.id);
  return sent;
}

export async function waitForEditor(app: TelegramWorkflow, start: number, threadId: number): Promise<number> {
  const editorCall = z.union([
    z.object({
      method: z.literal('sendMessage'),
      payload: z.object({ message_thread_id: z.literal(threadId), reply_markup: z.object({ force_reply: z.literal(true) }) }),
      result: z.object({ ok: z.literal(true), result: z.object({ message_id: z.number() }) }),
    }),
    z.object({
      method: z.literal('editMessageText'),
      payload: z.object({ message_id: z.number(), reply_markup: z.object({ force_reply: z.literal(true) }) }),
      result: z.object({ ok: z.literal(true), result: z.object({ message_id: z.number(), message_thread_id: z.literal(threadId) }) }),
    }),
  ]);
  let messageId: number | undefined;
  await app.waitForCondition(() => {
    for (const call of app.apiCalls.slice(start)) {
      const parsed = editorCall.safeParse(call);
      if (parsed.success) {
        messageId = parsed.data.result.result.message_id;
        return true;
      }
    }
    return false;
  });
  return messageId!;
}

export async function waitForMessageDeleted(app: TelegramWorkflow, messageId: number): Promise<void> {
  const deletion = z.object({
    method: z.literal('deleteMessage'),
    payload: z.object({ chat_id: z.literal(app.telegram.forum.chatId), message_id: z.literal(messageId) }),
    result: z.object({ ok: z.literal(true), result: z.literal(true) }),
  });
  await app.waitForCondition(() => app.apiCalls.some(call => deletion.safeParse(call).success));
  const [message] = await app.telegram.user.client.getMessages(app.telegram.forum.chat, [messageId]);
  assert.equal(message, null);
}

interface LifecycleWorkflow extends TelegramWorkflow {
  store: Pick<Store, 'isEnrolled' | 'getSession' | 'hasPendingCloseIcon'>;
  runtime: Pick<OmpRuntime, 'isRunning'>;
}
const reactionCall = z.object({
  method: z.literal('setMessageReaction'),
  payload: z.object({
    chat_id: z.number(), message_id: z.number(),
    reaction: z.array(z.object({ type: z.literal('emoji'), emoji: z.string() })),
  }),
});

export function reactionAttempts(app: TelegramWorkflow, messageId: number): string[][] {
  return app.apiCalls.flatMap(call => {
    const parsed = reactionCall.safeParse(call);
    return parsed.success && parsed.data.payload.chat_id === app.telegram.forum.chatId &&
      parsed.data.payload.message_id === messageId
      ? [parsed.data.payload.reaction.map(reaction => reaction.emoji)] : [];
  });
}

export async function waitForReactionAttempt(app: TelegramWorkflow, messageId: number, emoji: string): Promise<void> {
  await app.waitForCondition(() => reactionAttempts(app, messageId).some(reactions => reactions.includes(emoji)));
}

export async function changeTopicClosed(app: TelegramWorkflow, threadId: number, closed: boolean): Promise<void> {
  const event = await app.telegram.user.client.toggleForumTopicClosed({
    chatId: app.telegram.forum.chat, topicId: threadId, closed,
  });
  await app.waitForMessageHandled(event.id);
}

export async function setTopicClosed(app: LifecycleWorkflow, session: TopicSession, closed: boolean): Promise<void> {
  await changeTopicClosed(app, session.threadId, closed);
  await app.waitForCondition(() => app.store.getSession(session.id)?.status === (closed ? 'closed' : 'open') &&
    (!closed || !app.store.hasPendingCloseIcon(session.id)));
  assert.equal(await app.runtime.isRunning(session), false);
}

export async function waitForBackgroundCompletion(app: {
  omp: {logDirectory:string; flushLogs(): Promise<void>}; waitForCondition: TelegramWorkflow['waitForCondition'];
}, phase: string, options: {since?: number; timeoutMs?: number} = {}): Promise<void> {
  const since = options.since ?? Date.now();
  await app.waitForCondition(async () => {
    await app.omp.flushLogs();
    const lines = (await readFile(join(app.omp.logDirectory, 'events.jsonl'), 'utf8')).split('\n').slice(0, -1);
    for (let index = lines.length - 1; index >= 0; index--) {
      const entry = JSON.parse(lines[index]!);
      if (Date.parse(entry.time) < since) break;
      if (entry.event !== 'application.log' || entry.data?.event !== 'bot-background') continue;
      if (entry.data.phase === phase) return true;
    }
    return false;
  }, `background ${phase} completion`, options.timeoutMs);
}
