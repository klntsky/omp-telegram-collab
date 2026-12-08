import type { DatabaseSync } from 'node:sqlite';
import type { PendingPromptContent } from '../shared/contracts.js';
import { topicDestination } from '../shared/topic-destination.js';
import type { PromptExtension } from './telegram-commands.js';
import type { SessionStartRequest } from './bot/session-start.js';

interface LegacyFolderMessage {
  message_id:number;
  message_thread_id?:number;
  chat:{id:number};
  from:{id:number};
  reply_to_message?:{message_id:number;forum_topic_created?:unknown};
}
interface LegacyFolderUpdate {
  message?:LegacyFolderMessage;
  callback_query?:{from:{id:number}};
}
interface LegacyFolderPayload {
  source:LegacyFolderUpdate;
  authority?:LegacyFolderUpdate;
  albums?:LegacyFolderUpdate[];
  token:string; revision:number; state:unknown; messageId:number; expires:number;
  instanceId:number; defaultDir:string; options:string[];
  continuation: {
    kind:'prompt'|'proposal'|'topic'|'manual';
    content?:PendingPromptContent; task?:PendingPromptContent;
    extensions?:PromptExtension[]; worktree?:boolean; proposalMode?:boolean;
    skills:{names:string[];topicSkills:string[]}|string[];
    title?:string; name?:string;
  };
}

// Only schema-14 waits contain Telegram snapshots and raw prompt/proposal text.
// Convert once, transactionally, rather than teaching the runtime to reconstruct
// Context or to guess whether an already prepared topic task needs skill prefixes.
function upgradeFolderPayloads(db: DatabaseSync): void {
  const update = db.prepare('UPDATE folder_requests SET payload=? WHERE bot_id=? AND token=?');
  for (const row of db.prepare("SELECT bot_id,token,payload FROM folder_requests WHERE status IN ('waiting','claimed','interrupted')").all()) {
    const legacy = JSON.parse(String(row.payload)) as LegacyFolderPayload;
    const message = legacy.source.message!;
    const destination = topicDestination(message.chat.id,message.message_thread_id);
    const continuation = legacy.continuation;
    const manual = continuation.kind === 'manual';
    if (manual && destination.kind !== 'topic') throw new Error('Manual session requires a topic');
    const skills = Array.isArray(continuation.skills)
      ? {names:[],topicSkills:continuation.skills} : continuation.skills;
    const extensions = continuation.extensions ?? [];
    let task = continuation.kind === 'topic' ? continuation.task : continuation.content;
    if (task && !task.text.trim() && !task.images?.length && !task.documents?.length) task = undefined;
    if (task && !continuation.worktree && continuation.kind !== 'topic') {
      const names = [...new Set([...skills.topicSkills,...skills.names,
        ...extensions.flatMap(extension => extension.kind === 'skill' ? [extension.name] : [])])];
      if (names.length) task = {...task,text:`${names.map(name => `/skill:${name}`).join(' ')}\n\n${task.text}`};
    }
    const reply = message.reply_to_message;
    const start: SessionStartRequest = {
      origin:{destination,userId:message.from.id,messageId:message.message_id,
        messageIds:legacy.albums?.flatMap(update => update.message ? [update.message.message_id] : []) ?? [message.message_id],
        quoteMessageId:reply && !reply.forum_topic_created && reply.message_id !== message.message_thread_id ? reply.message_id : undefined},
      instanceId:legacy.instanceId,
      target:manual && destination.kind === 'topic'
        ? {kind:'existing',threadId:destination.threadId,name:continuation.title!}
        : {kind:'new',name:continuation.name},
      task,extensions,skills,worktree:continuation.worktree ?? false,proposalMode:continuation.proposalMode,
    };
    update.run(JSON.stringify({token:legacy.token,revision:legacy.revision,state:legacy.state,
      messageId:legacy.messageId,expires:legacy.expires,start,
      authorityUserId:legacy.authority?.message?.from.id ?? legacy.authority?.callback_query?.from.id,
      settings:{instanceId:legacy.instanceId,defaultDir:legacy.defaultDir,options:legacy.options}}),row.bot_id,row.token);
  }
}

const replySchema = `
CREATE TABLE replies (id INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL REFERENCES sessions(id),omp_session_id TEXT NOT NULL,entry_id TEXT NOT NULL,parent_entry_id TEXT,parts TEXT NOT NULL,reply_to INTEGER,generation INTEGER NOT NULL,next_part INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL CHECK(state IN ('pending','done')),error TEXT,UNIQUE(session_id,omp_session_id,entry_id));
CREATE TABLE IF NOT EXISTS reply_cooldowns (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,retry_after INTEGER NOT NULL);`;

const folderSchema = `
CREATE TABLE IF NOT EXISTS folder_requests(bot_id INTEGER NOT NULL,token TEXT NOT NULL,status TEXT NOT NULL,payload TEXT NOT NULL,diagnostic TEXT,PRIMARY KEY(bot_id,token));
CREATE TABLE IF NOT EXISTS folder_entries(bot_id INTEGER NOT NULL,chat_id INTEGER NOT NULL,thread_id INTEGER NOT NULL,message_id INTEGER NOT NULL,PRIMARY KEY(bot_id,chat_id,thread_id,message_id));`;

const schema = `
      ${folderSchema}
      CREATE TABLE IF NOT EXISTS groups (bot_id INTEGER NOT NULL,chat_id INTEGER NOT NULL,PRIMARY KEY(bot_id,chat_id));
      CREATE TABLE IF NOT EXISTS bot_status_topics (bot_id INTEGER NOT NULL,chat_id INTEGER NOT NULL,thread_id INTEGER NOT NULL CHECK(thread_id>1),PRIMARY KEY(bot_id,chat_id));
      CREATE TABLE IF NOT EXISTS detached_topics (bot_id INTEGER NOT NULL,chat_id INTEGER NOT NULL,thread_id INTEGER NOT NULL,PRIMARY KEY(bot_id,chat_id,thread_id));
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY,bot_id INTEGER NOT NULL,chat_id INTEGER NOT NULL,thread_id INTEGER NOT NULL,instance_id INTEGER NOT NULL CHECK(instance_id>0 AND instance_id<=9007199254740991),cwd TEXT NOT NULL,name TEXT NOT NULL,status TEXT NOT NULL,runtime TEXT NOT NULL,created_at INTEGER NOT NULL,UNIQUE(bot_id,chat_id,thread_id));
      CREATE TABLE IF NOT EXISTS snapshot_baselines (session_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS reply_targets (session_id TEXT PRIMARY KEY REFERENCES sessions(id),message_id INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS session_generations (session_id TEXT PRIMARY KEY REFERENCES sessions(id),generation INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS session_topic_finish_icons (session_id TEXT PRIMARY KEY REFERENCES sessions(id),icon_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_pending_close_icons (session_id TEXT PRIMARY KEY REFERENCES sessions(id));
      CREATE TABLE IF NOT EXISTS session_pending_titles (session_id TEXT PRIMARY KEY REFERENCES sessions(id),title TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_topic_title_prefixes (session_id TEXT PRIMARY KEY REFERENCES sessions(id),prefix TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_entries (session_id TEXT PRIMARY KEY REFERENCES sessions(id),message_id INTEGER NOT NULL,markup TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS new_topic_skills (session_id TEXT PRIMARY KEY REFERENCES sessions(id),names TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending_skills (bot_id INTEGER NOT NULL,chat_id INTEGER NOT NULL,thread_id INTEGER NOT NULL,user_id INTEGER NOT NULL,name TEXT NOT NULL,PRIMARY KEY(bot_id,chat_id,thread_id,user_id,name));
      CREATE TABLE IF NOT EXISTS skill_catalogs (instance_id INTEGER PRIMARY KEY,skills TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS setup_requests (code TEXT PRIMARY KEY,bot_id INTEGER NOT NULL,chat_id INTEGER NOT NULL,user_id INTEGER NOT NULL,username TEXT,title TEXT NOT NULL,expires_at INTEGER NOT NULL,UNIQUE(bot_id,chat_id,user_id));
      CREATE TABLE IF NOT EXISTS settings_panels (bot_id INTEGER NOT NULL,token TEXT NOT NULL,panel TEXT NOT NULL,PRIMARY KEY(bot_id,token));
      CREATE TABLE prompt_submissions (id INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL REFERENCES sessions(id),omp_session_id TEXT NOT NULL,sender TEXT NOT NULL,message_id INTEGER,text TEXT NOT NULL,fingerprint TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','uncertain','ambiguous')),UNIQUE(session_id,omp_session_id,message_id));
      CREATE TABLE prompt_receipts (session_id TEXT NOT NULL REFERENCES sessions(id),omp_session_id TEXT NOT NULL,entry_id TEXT NOT NULL,message_id INTEGER,submitted_locally INTEGER NOT NULL CHECK(submitted_locally IN (0,1)),PRIMARY KEY(session_id,omp_session_id,entry_id));
      ${replySchema}
      CREATE TABLE prompt_message_aliases (session_id TEXT NOT NULL REFERENCES sessions(id),source_message_id INTEGER NOT NULL,message_id INTEGER NOT NULL,PRIMARY KEY(session_id,source_message_id,message_id));
      CREATE TABLE message_anchors (session_id TEXT NOT NULL REFERENCES sessions(id),omp_session_id TEXT NOT NULL,chat_id INTEGER NOT NULL,message_id INTEGER NOT NULL,entry_id TEXT NOT NULL,parent_entry_id TEXT,kind TEXT NOT NULL CHECK(kind IN ('collab-prompt','assistant')),part_index INTEGER NOT NULL CHECK(part_index>=0),PRIMARY KEY(session_id,omp_session_id,chat_id,message_id));
      CREATE TABLE session_preparations (session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id),kind TEXT NOT NULL DEFAULT 'topic' CHECK(kind IN ('topic','fork')));
      CREATE TABLE worktree_confirmations (session_id TEXT PRIMARY KEY REFERENCES sessions(id),message_id INTEGER NOT NULL,admin_id INTEGER NOT NULL,token TEXT NOT NULL,identity TEXT NOT NULL);
`;

const promptQueueSchema = `CREATE TABLE IF NOT EXISTS prompt_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  authority_user_id INTEGER NOT NULL,
  content TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','submitted')),
  submission_id INTEGER UNIQUE,
  acceptance_deadline INTEGER,
  available_at INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  UNIQUE(session_id,message_id)
);
-- Keep only source identity after dequeue, including session deletion; no prompt payload or session cascade belongs here.
CREATE TABLE IF NOT EXISTS prompt_admissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  UNIQUE(session_id,message_id)
);
CREATE TABLE IF NOT EXISTS prompt_queue_preparations (
  prompt_id INTEGER PRIMARY KEY REFERENCES prompt_queue(id) ON DELETE CASCADE,
  preparation TEXT NOT NULL
);`;

function upgradeReplies(db: DatabaseSync, version: 10 | 11): void {
  db.exec('ALTER TABLE replies RENAME TO replies_before_upgrade');
  db.exec(replySchema);
  if (version === 10) {
    // The old rows meant "seen", including copied history, not confirmed delivery.
    // Preserve that exclusion rather than replaying whole conversations on upgrade.
    db.exec(`INSERT INTO replies (session_id,omp_session_id,entry_id,parts,generation,state)
      SELECT r.session_id,r.omp_session_id,r.entry_id,'[]',COALESCE(g.generation,0),'done'
      FROM replies_before_upgrade r LEFT JOIN session_generations g ON g.session_id=r.session_id`);
  } else {
    db.exec(`INSERT INTO replies
      SELECT id,session_id,omp_session_id,entry_id,parent_entry_id,parts,reply_to,generation,next_part,
        CASE WHEN state='uncertain' THEN 'pending' ELSE state END,error
      FROM replies_before_upgrade`);
  }
  db.exec('DROP TABLE replies_before_upgrade');
}

export function initializeDatabase(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
    if (version !== 0 && version !== 10 && version !== 11 && version !== 12 && version !== 13 && version !== 14 && version !== 15)
      throw new Error(`Unsupported database schema version ${version}`);
    if (version === 0) {
      const existing = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();
      if (existing) throw new Error('Unsupported existing database');
      db.exec(schema);
    }
    if (version === 10 || version === 11) upgradeReplies(db, version);
    db.exec(promptQueueSchema);
    if (version !== 13 && version !== 14 && version !== 15) {
      // Disk and Collab wire ancestry differ for the same native entry. Retain
      // all delivery/provenance data while removing the obsolete identity fields.
      // https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/collab/host.ts#L153-L169
      db.exec('ALTER TABLE message_anchors DROP COLUMN parent_entry_id');
      db.exec('ALTER TABLE replies DROP COLUMN parent_entry_id');
    }
    if (version !== 15) {
      db.exec(folderSchema);
      if (version !== 0) upgradeFolderPayloads(db);
      db.exec('PRAGMA user_version=15');
    }
    db.exec('COMMIT');
  } catch (error) {
    try { if (db.isTransaction) db.exec('ROLLBACK'); }
    catch (rollbackError) {
      throw new AggregateError([error, rollbackError],
        `${error instanceof Error ? error.message : String(error)}\n${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
    }
    throw error;
  }
}
