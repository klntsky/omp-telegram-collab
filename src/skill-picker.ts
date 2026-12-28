import { randomBytes } from 'node:crypto';
import type { Context } from 'grammy';
import type { InlineKeyboardMarkup } from 'grammy/types';
import type { TopicSession } from '../shared/contracts.js';
import type { Store, PendingSkillKey } from './store.js';
import { sameTopicDestination } from '../shared/topic-destination.js';
import { contextDestination, replyTo } from './telegram-destination.js';
import { isMentionableSkillName } from './skill-commands.js';
import { escapeHtml } from './telegram-html.js';

export interface SkillCatalogEntry { name: string; description: string }
interface Picker {
  key: PendingSkillKey;
  instanceId: number;
  cwd: string;
  skills: SkillCatalogEntry[];
  expires: number;
}
interface Options {
  store: Store;
  botId: () => number;
  username: () => string;
  authorize: (chatId: number, userId: number) => Promise<void>;
  instanceId: (chatId: number) => number;
  cwd: (chatId: number) => string;
  listSkills: (instanceId: number, session?: TopicSession) => Promise<SkillCatalogEntry[]>;
}
export class SkillPicker {
  private readonly pickers = new Map<string, Picker>();
  constructor(private readonly options: Options) {}
  key(ctx: Context): PendingSkillKey {
    return { botId: this.options.botId(), destination: contextDestination(ctx), userId: ctx.from!.id };
  }
  private prune(): void {
    for (const [token, picker] of this.pickers) if (picker.expires <= Date.now()) this.pickers.delete(token);
  }
  private keyboard(token: string, picker: Picker, offset: number): InlineKeyboardMarkup {
    const navigation = [];
    if (offset > 0) navigation.push({ text: 'Previous', callback_data: `skills:page:${token}:${offset - 20}` });
    if (offset + 20 < picker.skills.length) navigation.push({ text: 'Next', callback_data: `skills:page:${token}:${offset + 20}` });
    return { inline_keyboard: [
      [{ text: 'Search skills', switch_inline_query_current_chat: `skills ${token} ` }],
      ...picker.skills.slice(offset, offset + 20).map((skill, index) => [
        { text: `/skill:${skill.name}`, callback_data: `skills:add:${token}:${offset + index}` },
      ]),
      ...(navigation.length ? [navigation] : []),
      [{ text: 'Clear skills', callback_data: `skills:clear:${token}` }],
    ] };
  }
  private cursor(value: string): number | undefined {
    if (!/^(0|[1-9]\d*)$/.test(value)) return undefined;
    const offset = Number(value);
    return Number.isSafeInteger(offset) ? offset : undefined;
  }
  async open(ctx: Context, session?: TopicSession, clear = false): Promise<void> {
    const key = this.key(ctx);
    await this.options.authorize(key.destination.chatId, key.userId);
    if (clear) {
      this.options.store.clearPendingSkills(key);
      await replyTo(ctx, contextDestination(ctx), 'Pending skills cleared.');
      return;
    }
    const instanceId = this.options.instanceId(key.destination.chatId);
    const cwd = session?.cwd ?? this.options.cwd(key.destination.chatId);
    const catalog = await this.options.listSkills(instanceId, session);
    const skills = catalog.filter(skill => isMentionableSkillName(skill.name));
    const unsupported = catalog.length - skills.length;
    if (this.options.instanceId(key.destination.chatId) !== instanceId) throw new Error('The group instance assignment changed');
    if ((session?.cwd ?? this.options.cwd(key.destination.chatId)) !== cwd) throw new Error('The skill discovery directory changed');
    this.prune();
    if (this.pickers.size >= 1024) throw new Error('Too many active skill pickers. Try again after a picker expires.');
    const token = randomBytes(12).toString('hex');
    const picker = { key, instanceId, cwd, skills, expires: Date.now() + 600000 };
    this.pickers.set(token, picker);
    const pending = this.options.store.getPendingSkills(key);
    await replyTo(ctx, contextDestination(ctx), `${pending.length ? `Your next message will mention ${pending.map(name => `/skill:${name}`).join(', ')}.` : 'No skills selected.'}\nChoose skills for your next prompt. In General, send /p or /new followed by your task.${unsupported ? `\n${unsupported} skill name(s) cannot be represented as /skill:name because they contain whitespace or control/path characters.` : ''}`, {
      reply_markup: this.keyboard(token, picker, 0),
    });
  }
  async choose(ctx: Context, name: string, session?: TopicSession): Promise<void> {
    const key = this.key(ctx);
    await this.options.authorize(key.destination.chatId, key.userId);
    const instanceId = this.options.instanceId(key.destination.chatId);
    const cwd = session?.cwd ?? this.options.cwd(key.destination.chatId);
    const skills = (await this.options.listSkills(instanceId, session)).filter(skill => isMentionableSkillName(skill.name));
    const index = skills.findIndex(skill => skill.name === name);
    if (index === -1) throw new Error(`Skill is no longer available: /skill:${name}`);
    this.prune();
    if (this.pickers.size >= 1024) throw new Error('Too many active skill pickers. Try again after a picker expires.');
    const token = randomBytes(12).toString('hex');
    this.pickers.set(token, { key, instanceId, cwd, skills, expires: Date.now() + 600000 });
    await this.select(ctx, token, index, session);
  }
  async inline(ctx: Context): Promise<void> {
    if (!ctx.inlineQuery || !ctx.from || ctx.from.is_bot) return;
    this.prune();
    const match = ctx.inlineQuery.query.match(/^skills ([a-f0-9]{24})(?:\s+([\s\S]*))?$/);
    const picker = match ? this.pickers.get(match[1]!) : undefined;
    if (!picker || picker.key.userId !== ctx.from.id) {
      await ctx.answerInlineQuery([], { cache_time: 0, is_personal: true });
      return;
    }
    await this.options.authorize(picker.key.destination.chatId, ctx.from.id);
    if (this.options.instanceId(picker.key.destination.chatId) !== picker.instanceId) throw new Error('The group instance assignment changed');
    const session = this.options.store.getTopic({botId:picker.key.botId,destination:picker.key.destination});
    if ((session?.cwd ?? this.options.cwd(picker.key.destination.chatId)) !== picker.cwd) throw new Error('The skill discovery directory changed');
    const query = (match![2] ?? '').trim().toLowerCase();
    const offset = this.cursor(ctx.inlineQuery.offset || '0');
    const results = [];
    let nextOffset = '';
    if (offset !== undefined && offset < picker.skills.length) {
      // Resume at the next matching catalog index, preserving IDs without allocating every result.
      // Client::process_answer_inline_query_query passes next_offset through unchanged:
      // https://github.com/tdlib/telegram-bot-api/blob/master/telegram-bot-api/Client.cpp
      for (let index = offset; index < picker.skills.length; index++) {
        const skill = picker.skills[index]!;
        if (!`${skill.name} ${skill.description}`.toLowerCase().includes(query)) continue;
        if (results.length === 50) { nextOffset = String(index); break; }
        const text = `/skill:${skill.name}`;
        results.push({ type: 'article' as const, id: `${match![1]}:${index}`, title: text,
          description: skill.description.slice(0, 256), input_message_content: {
            message_text: `<a href="${escapeHtml(`https://t.me/${this.options.username()}?start=skill_${match![1]}_${index}`)}">${escapeHtml(text)}</a>`,
            parse_mode: 'HTML' as const,
          } });
      }
    }
    await ctx.answerInlineQuery(results, { cache_time: 0, is_personal: true, next_offset: nextOffset });
  }
  async callback(ctx: Context, data: string, session?: TopicSession): Promise<boolean> {
    const match = data.match(/^skills:(add|clear|page):([a-f0-9]{24})(?::(\d+))?$/);
    if (!match) return false;
    const message = ctx.callbackQuery && 'message' in ctx.callbackQuery ? ctx.callbackQuery.message : undefined;
    if (!message || !('from' in message) || message.from?.id !== this.options.botId()) return true;
    if (match[1] === 'page') {
      await ctx.answerCallbackQuery();
      const picker = await this.validate(ctx, match[2]!, session);
      if (!picker) return true;
      const offset = this.cursor(match[3] ?? '');
      if (offset === undefined || offset % 20 !== 0 || offset > Math.max(0, picker.skills.length - 1)) {
        await replyTo(ctx, contextDestination(ctx), 'This skill page is invalid. Open /skills again.');
        return true;
      }
      const replyMarkup = this.keyboard(match[2]!, picker, offset);
      if (JSON.stringify(message.reply_markup) !== JSON.stringify(replyMarkup)) {
        await ctx.editMessageReplyMarkup({ reply_markup: replyMarkup });
      }
      return true;
    }
    await this.select(ctx, match[2]!, match[1] === 'clear' ? undefined : Number(match[3]), session);
    return true;
  }
  async selection(ctx: Context, text: string, session?: TopicSession): Promise<void> {
    const message = ctx.message;
    if (!message || !('via_bot' in message) || message.via_bot?.id !== this.options.botId()) {
      await replyTo(ctx, contextDestination(ctx), 'Use /skills to select a skill for your next prompt.');
      return;
    }
    const entity = 'entities' in message ? message.entities?.find(entity => entity.type === 'text_link' && entity.offset === 0 && entity.length === text.length) : undefined;
    const match = entity && 'url' in entity ? entity.url.match(/\?start=skill_([a-f0-9]{24})_(\d+)$/) : undefined;
    if (!match) { await replyTo(ctx, contextDestination(ctx), 'This skill selection is invalid. Open /skills again.'); return; }
    const picker = this.pickers.get(match[1]!);
    if (picker?.skills[Number(match[2])]?.name !== text.slice(7)) { await replyTo(ctx, contextDestination(ctx), 'This skill selection expired. Open /skills again.'); return; }
    await this.select(ctx, match[1]!, Number(match[2]), session);
  }
  private async select(ctx: Context, token: string, index: number | undefined, session?: TopicSession): Promise<void> {
    const picker = await this.validate(ctx, token, session);
    if (!picker) return;
    const key = this.key(ctx);
    if (index === undefined) this.options.store.clearPendingSkills(key);
    else {
      const skill = picker.skills[index];
      if (!skill) throw new Error('Unknown skill selection');
      const available = await this.options.listSkills(picker.instanceId, session);
      if (!available.some(entry => entry.name === skill.name)) throw new Error(`Skill is no longer available: /skill:${skill.name}`);
      if (this.options.instanceId(key.destination.chatId) !== picker.instanceId) throw new Error('The group instance assignment changed');
      if ((session?.cwd ?? this.options.cwd(key.destination.chatId)) !== picker.cwd) throw new Error('The skill discovery directory changed');
      this.options.store.addPendingSkill(key, skill.name);
    }
    const skills = this.options.store.getPendingSkills(key);
    await replyTo(ctx, contextDestination(ctx), skills.length ? `Your next message will mention ${skills.map(name => `/skill:${name}`).join(', ')}.` : 'Pending skills cleared.', {
      reply_markup: { inline_keyboard: [[{ text: 'Add another skill', switch_inline_query_current_chat: `skills ${token} ` }],
        [{ text: 'Clear skills', callback_data: `skills:clear:${token}` }]] },
    });
  }
  private async validate(ctx: Context, token: string, session?: TopicSession): Promise<Picker | undefined> {
    this.prune();
    const picker = this.pickers.get(token);
    const key = this.key(ctx);
    if (!picker || picker.key.userId !== key.userId || !sameTopicDestination(picker.key.destination, key.destination)) {
      await replyTo(ctx, contextDestination(ctx), 'This skill picker belongs to another user or topic, or expired. Open /skills here.');
      return;
    }
    await this.options.authorize(key.destination.chatId, key.userId);
    if (this.options.instanceId(key.destination.chatId) !== picker.instanceId) throw new Error('The group instance assignment changed');
    const currentSession = session ?? this.options.store.getTopic({ botId: key.botId, destination: key.destination });
    if ((currentSession?.cwd ?? this.options.cwd(key.destination.chatId)) !== picker.cwd) throw new Error('The skill discovery directory changed');
    if (currentSession && currentSession.status !== 'open') {
      await replyTo(ctx, contextDestination(ctx), 'Reopen this topic before selecting skills.');
      return;
    }
    return picker;
  }
}
