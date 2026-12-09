import type { Message, RichBlock, RichText } from 'grammy/types';
import { parseTelegramCommand, type PromptExtension } from './telegram-commands.js';

export interface TelegramImage { fileId: string; mimeType: string }
export interface TelegramContent { text: string; images: TelegramImage[]; documents?: {fileId:string;fileName:string}[] }
export type InputIntent =
  | { kind: 'ignore' }
  | { kind: 'event' }
  | { kind: 'invalid'; error: Error }
  | { kind: 'command'; action: string; argument: string }
  | { kind: 'skill-selection'; text: string }
  | { kind: 'question-answer'; token: string; text: string }
  | { kind: 'ended-question' }
  | { kind: 'new-task' | 'session-prompt'; content: TelegramContent; extensions?: PromptExtension[]; explicitPrompt?: boolean };

export interface InputContext {
  botId: number;
  username: string;
  allMessagesArePrompts: boolean;
  skillAliases: ReadonlyMap<string, { name: string }>;
  question?: string;
  endedQuestion: boolean;
}

function richText(text: RichText, bot?: {id:number;username:string;mentioned?:boolean}): string {
  if (typeof text === 'string') return text;
  if (Array.isArray(text)) return text.map(part => richText(part,bot)).join('');
  if (bot && ((text.type === 'mention' && text.username.toLowerCase() === bot.username.toLowerCase()) ||
      (text.type === 'text_mention' && text.user.id === bot.id))) {
    bot.mentioned = true;
    return '';
  }
  if ('text' in text) {
    const label = richText(text.text,bot);
    return text.type === 'url' && label !== text.url ? `${label} (${text.url})` : label;
  }
  if (text.type === 'custom_emoji') return text.alternative_text;
  if (text.type === 'mathematical_expression') return text.expression;
  if (text.type === 'button') return richText(text.button.text,bot);
  return '';
}

function richBlocks(blocks: RichBlock[], images: TelegramImage[], bot?: {id:number;username:string;mentioned?:boolean}, documents: NonNullable<TelegramContent['documents']> = []): string {
  return blocks.map(block => {
    const parts: string[] = [];
    if (block.type === 'blockquote' || block.type === 'expandable_blockquote' || block.type === 'pullquote') {
      const content = block.type === 'blockquote' ? richBlocks(block.blocks,images,bot,documents) : richText(block.text,bot);
      const quote = [content,block.credit === undefined ? '' : richText(block.credit,bot)].filter(Boolean).join('\n\n');
      return quote ? quote.split('\n').map(line => `> ${line}`).join('\n') : '';
    }
    if (block.type === 'list') {
      return block.items.map(item => {
        const label = item.has_checkbox ? `${item.label} [${item.is_checked ? 'x' : ' '}]` : item.label;
        return `${label} ${richBlocks(item.blocks,images,bot,documents).replace(/\n/g,'\n  ')}`;
      }).join('\n');
    }
    if (block.type === 'table') {
      parts.push(block.cells.map(row => row.map(cell => cell.text === undefined ? '' : richText(cell.text,bot)).join('\t')).join('\n'));
    }
    if (block.type === 'details') parts.push(richText(block.summary,bot));
    if ('text' in block) parts.push(richText(block.text,bot));
    if ('expression' in block) parts.push(block.expression);
    if ('blocks' in block) parts.push(richBlocks(block.blocks,images,bot,documents));
    if (block.type === 'photo' && block.photo.length) {
      const photo = block.photo.reduce((largest,size) => size.width * size.height > largest.width * largest.height ? size : largest);
      images.push({fileId:photo.file_id,mimeType:'image/jpeg'});
    }
    if (block.type === 'document') documents.push({fileId:block.document.file_id,fileName:block.document.file_name ?? 'document'});
    if (block.type === 'map') parts.push(`${block.location.latitude}, ${block.location.longitude}`);
    if (block.type === 'buttons') parts.push(block.buttons.map(button => richText(button.text,bot)).join(' '));
    if (block.type === 'table' && block.caption !== undefined) parts.push(richText(block.caption,bot));
    else if ('caption' in block && block.caption !== undefined && typeof block.caption === 'object' && 'text' in block.caption) {
      parts.push(richText(block.caption.text,bot));
      if ('credit' in block.caption && block.caption.credit) parts.push(richText(block.caption.credit,bot));
    }
    return parts.filter(Boolean).join('\n\n');
  }).filter(Boolean).join('\n\n');
}

function messageText(message: Message, bot?: {id:number;username:string;mentioned?:boolean}, images: TelegramImage[] = [], documents: NonNullable<TelegramContent['documents']> = []): string | undefined {
  if (message.rich_message) return richBlocks(message.rich_message.blocks,images,bot,documents);
  let text = 'text' in message ? message.text : 'caption' in message ? message.caption : undefined;
  if (!bot || text === undefined) return text;
  const entities = 'entities' in message ? message.entities ?? [] : message.caption_entities ?? [];
  for (const entity of [...entities].reverse()) {
    if ((entity.type === 'mention' && text.slice(entity.offset,entity.offset+entity.length).toLowerCase() === `@${bot.username.toLowerCase()}`) ||
        (entity.type === 'text_mention' && entity.user.id === bot.id)) {
      bot.mentioned = true;
      text = text.slice(0,entity.offset) + text.slice(entity.offset+entity.length);
    }
  }
  return text;
}

export function normalizeMessage(messages: readonly Message[]): TelegramContent {
  const texts: string[] = [];
  const images: TelegramImage[] = [];
  const documents: NonNullable<TelegramContent['documents']> = [];
  for (const message of messages) {
    const text = messageText(message,undefined,images,documents);
    if (text) texts.push(text);
    const photo = message.photo?.length ? message.photo.reduce((largest, size) => size.width * size.height > largest.width * largest.height ? size : largest) : undefined;
    if (photo) images.push({fileId:photo.file_id,mimeType:'image/jpeg'});
    if (message.document && !message.rich_message) documents.push({fileId:message.document.file_id,fileName:message.document.file_name ?? 'document'});
  }
  return {text:texts.join('\n\n'),images,...(documents.length ? {documents} : {})};
}

export function classifyMessage(message: Message, content: TelegramContent, context: InputContext, messages: readonly Message[] = [message]): InputIntent {
  const lifecycle = 'forum_topic_created' in message || 'forum_topic_edited' in message || 'forum_topic_closed' in message || 'forum_topic_reopened' in message;
  if ('forward_origin' in message || 'forward_date' in message || (message.from?.is_bot && !lifecycle)) return {kind:'ignore'};
  if (lifecycle) return {kind:'event'};
  if (!message.from || message.from.is_bot) return {kind:'ignore'};
  let reply = message.reply_to_message;
  let selected = false;
  let explicitPrompt = false;
  if (reply && !content.images.length && !content.documents?.length) {
    const parsed = content.text.startsWith('/') ? parseTelegramCommand(content.text,context.username,context.skillAliases) : undefined;
    const bot = {id:context.botId,username:context.username,mentioned:false};
    const addressedText = parsed ? undefined : messages.map(part => messageText(part,bot)).filter(Boolean).join('\n\n').trim();
    const barePrompt = parsed?.kind === 'prompt' && parsed.action === 'p' && !parsed.text && !parsed.extensions.length;
    explicitPrompt = barePrompt;
    const bareMention = !context.question && !context.endedQuestion && bot.mentioned && !addressedText;
    if (barePrompt || bareMention) {
      // Select only Telegram's embedded message, never its author's authority or reply chain.
      // Keeping Context untouched preserves the invoking user's authorization and destination.
      message = reply;
      messages = [reply];
      content = normalizeMessage([reply]);
      reply = undefined;
      selected = true;
    }
  }
  const quote = () => {
    const quoted = reply && messageText(reply);
    return quoted ? quoted.split(/\r?\n/).map(line => `> ${line}`).join('\n') : '';
  };
  const withContext = (text: string): TelegramContent => {
    const quoted = quote();
    return {...content,text:quoted ? text ? `${quoted}\n\n${text}` : quoted : text};
  };
  if (content.text.startsWith('/')) {
    const parsed = parseTelegramCommand(content.text, context.username, context.skillAliases);
    if (parsed.kind === 'ignore') return parsed;
    if (parsed.kind === 'invalid') return parsed;
    if (parsed.kind === 'selection') {
      if (content.images.length || content.documents?.length) return {kind:'session-prompt',content:withContext(''),extensions:[{kind:'skill',name:parsed.name}]};
      return {kind:'skill-selection',text:`/skill:${parsed.name}`};
    }
    if (parsed.kind === 'prompt') return {
      kind:parsed.action === 'new' ? 'new-task' : 'session-prompt',
      content:withContext(parsed.text),
      ...(parsed.action === 'p' ? {explicitPrompt:true} : {}),
      ...(parsed.extensions.length ? {extensions:parsed.extensions} : {}),
    };
    if (parsed.kind === 'command' && (content.images.length || content.documents?.length)) {
      const skill = context.skillAliases.get(parsed.action);
      if (skill) return {kind:'session-prompt',content:withContext(''),extensions:[{kind:'skill',name:skill.name}]};
    }
    return parsed;
  }
  if (!content.text.trim() && !content.images.length && !content.documents?.length) return {kind:'ignore'};
  if (!selected && context.question) return {kind:'question-answer',token:context.question,text:content.text};
  if (!selected && context.endedQuestion) return {kind:'ended-question'};
  const directed = reply?.from?.id === context.botId && !('forum_topic_created' in reply) && reply.message_id !== message.message_thread_id;
  const bot = {id:context.botId,username:context.username,mentioned:false};
  // Client::get_input_media stores entities per album member, so strip before joining captions.
  // https://github.com/tdlib/telegram-bot-api/blob/master/telegram-bot-api/Client.cpp
  let text = messages.map(part => messageText(part,bot)).filter(Boolean).join('\n\n');
  if (directed) return {kind:'session-prompt',content:withContext(bot.mentioned ? text.trim() : content.text)};
  if (!selected && !context.allMessagesArePrompts && !bot.mentioned) return {kind:'ignore'};
  text = text.trim();
  if (!text && !content.images.length && !content.documents?.length) return {kind:'ignore'};
  return {kind:'session-prompt',content:bot.mentioned ? withContext(text) : {...content,text},...(explicitPrompt ? {explicitPrompt:true} : {})};
}
