import type { DatabaseSync } from 'node:sqlite';
import type { TopicDestination } from '../../shared/topic-destination.js';
import type { SessionStartRequest } from './session-start.js';
export interface FolderRequest {
  token: string;
  revision: number;
  state: {kind:'choose';offset:number} | {kind:'entry'} | {kind:'create';path:string} | {kind:'failed';path:string;create:boolean;error:string};
  start: SessionStartRequest;
  authorityUserId?: number;
  messageId: number;
  expires: number;
  settings: {instanceId:number;defaultDir:string;options:string[]};
}

// Claim a specific revision before side effects. Interrupted admissions cannot be
// replayed safely because Telegram topic creation may already have succeeded.
export class FolderRequests {
  constructor(private readonly db: DatabaseSync, private readonly botId: () => number) {}
  get(token: string): FolderRequest | undefined {
    const row = this.db.prepare("SELECT payload FROM folder_requests WHERE bot_id=? AND token=? AND status='waiting'").get(this.botId(),token);
    return row ? JSON.parse(String(row.payload)) : undefined;
  }
  insert(request: FolderRequest): void {
    this.db.prepare("INSERT INTO folder_requests(bot_id,token,status,payload) VALUES(?,?,'waiting',?)")
      .run(this.botId(),request.token,JSON.stringify(request));
  }
  claim(request: FolderRequest): boolean {
    return this.db.prepare("UPDATE folder_requests SET status='claimed' WHERE bot_id=? AND token=? AND status='waiting' AND json_extract(payload,'$.revision')=?")
      .run(this.botId(),request.token,request.revision).changes === 1;
  }
  save(request: FolderRequest): void {
    const saved = this.db.prepare("UPDATE folder_requests SET status='waiting',payload=? WHERE bot_id=? AND token=? AND status='claimed' AND json_extract(payload,'$.revision')=?")
      .run(JSON.stringify({...request,revision:request.revision+1}),this.botId(),request.token,request.revision);
    if (saved.changes !== 1) throw new Error('This folder request is no longer active.');
    request.revision++;
  }
  finish(request: FolderRequest, status: 'retired' | 'expired' | 'completed' | 'interrupted', error?: unknown): void {
    this.db.prepare("UPDATE folder_requests SET status=?,diagnostic=?,payload=CASE WHEN ?='interrupted' THEN payload ELSE '{}' END WHERE bot_id=? AND token=? AND (status='claimed' OR status=?)")
      .run(status,error === undefined ? null : error instanceof Error ? error.stack ?? error.message : String(error),status,this.botId(),request.token,status);
  }
  own(request:FolderRequest): void {
    const destination = request.start.origin.destination;
    this.db.prepare('INSERT OR IGNORE INTO folder_entries(bot_id,chat_id,thread_id,message_id) VALUES(?,?,?,?)').run(this.botId(),destination.chatId,destination.kind === 'topic' ? destination.threadId : 1,request.messageId);
  }
  owns(destination:TopicDestination,messageId:number): boolean {
    return !!this.db.prepare('SELECT 1 FROM folder_entries WHERE bot_id=? AND chat_id=? AND thread_id=? AND message_id=?').get(this.botId(),destination.chatId,destination.kind === 'topic' ? destination.threadId : 1,messageId);
  }
  expired(): FolderRequest[] {
    return this.db.prepare("SELECT payload FROM folder_requests WHERE bot_id=? AND status='waiting' AND json_extract(payload,'$.expires')<=?")
      .all(this.botId(),Date.now()).map(row => JSON.parse(String(row.payload)));
  }
  invalidate(): void {
    this.db.prepare('UPDATE folder_requests SET status=\'retired\',payload=\'{}\' WHERE bot_id=? AND status IN (\'waiting\',\'claimed\')').run(this.botId());
  }
  find(destination: TopicDestination, messageId: number): FolderRequest | undefined {
    const row = this.db.prepare("SELECT payload FROM folder_requests WHERE bot_id=? AND status='waiting' AND json_extract(payload,'$.start.origin.destination.chatId')=? AND COALESCE(json_extract(payload,'$.start.origin.destination.threadId'),1)=? AND json_extract(payload,'$.messageId')=?")
      .get(this.botId(),destination.chatId,destination.kind === 'topic' ? destination.threadId : 1,messageId);
    return row ? JSON.parse(String(row.payload)) : undefined;
  }
}
