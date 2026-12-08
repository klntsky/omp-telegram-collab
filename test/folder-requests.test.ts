import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { initializeDatabase } from '../src/migrations.js';
import { FolderRequests } from '../src/bot/folder-requests.js';

// These fixtures describe the old stored payload, not mocked Telegram API responses.
function legacy(token: string, kind = 'prompt') {
  return {token,revision:7,state:{kind:'entry'},messageId:90,expires:Date.now()+300000,
    source:{message:{message_id:20,message_thread_id:17,chat:{id:-100},from:{id:4},reply_to_message:{message_id:18}}},
    authority:{callback_query:{from:{id:5}}},albums:[{message:{message_id:20}},{message:{message_id:21}}],
    instanceId:1,defaultDir:'/work',options:['.','other'],
    continuation:{kind,content:{text:'task'},task:{text:'/skill:prepared\n\ntask'},
      extensions:[{kind:'skill',name:'explicit'}],worktree:false,skills:{names:['selected'],topicSkills:['default']}}};
}

// Permanent: published database upgrades must preserve pending admissions and exact
// entry ownership across reopen. Live workflows do not exercise old-format revision claims.
test('folder schema upgrade preserves intent and conditional admission across reopen', async () => {
  const directory = await mkdtemp('/dev/shm/omp-folder-requests-');
  const filename = join(directory,'requests.sqlite');
  let db = new DatabaseSync(filename);
  try {
    initializeDatabase(db);
    db.exec('PRAGMA user_version=14');
    const insert = db.prepare('INSERT INTO folder_requests VALUES(1,?,?,?,?)');
    for (const [token,status,kind] of [['pending','waiting','prompt'],['claimed','claimed','topic'],['interrupted','interrupted','proposal']]) {
      insert.run(token!,status!,JSON.stringify(legacy(token!,kind)),'original diagnostic');
    }
    const manual = {...legacy('manual'),messageId:91,
      continuation:{kind:'manual',title:'Existing topic',skills:['default']}};
    insert.run('manual','waiting',JSON.stringify(manual),null);
    const empty = legacy('empty');
    empty.messageId = 92;
    empty.continuation.content.text = '';
    insert.run('empty','waiting',JSON.stringify(empty),null);
    insert.run('terminal','completed','{}',null);
    db.exec('INSERT INTO folder_entries VALUES(1,-100,17,90)');
    initializeDatabase(db);
    db.close();
    db = new DatabaseSync(filename);
    const requests = new FolderRequests(db,() => 1);
    const destination = {kind:'topic',chatId:-100,threadId:17} as const;
    const request = requests.find(destination,90)!;
    assert.equal(request.revision,7);
    assert.deepEqual(request.start.origin,{destination,userId:4,messageId:20,messageIds:[20,21],quoteMessageId:18});
    assert.equal(request.start.task?.text,'/skill:default /skill:selected /skill:explicit\n\ntask');
    assert.equal(request.authorityUserId,5);
    assert.deepEqual(request.settings,{instanceId:1,defaultDir:'/work',options:['.','other']});
    const existing = requests.get('manual')!.start;
    assert.deepEqual(existing.target,{kind:'existing',threadId:17,name:'Existing topic'});
    assert.deepEqual(existing.skills,{names:[],topicSkills:['default']});
    assert.equal(requests.get('empty')!.start.task,undefined);
    assert.deepEqual(requests.get('empty')!.start.skills,{names:['selected'],topicSkills:['default']});
    assert.equal(requests.owns(destination,90),true);
    assert.equal(requests.owns({...destination,threadId:18},90),false);
    assert.equal(new FolderRequests(db,() => 2).owns(destination,90),false);
    const stale = structuredClone(request);
    assert.equal(requests.claim(request),true);
    requests.save(request);
    assert.equal(requests.claim(stale),false);
    assert.equal(requests.claim(request),true);
    requests.finish(request,'retired');
    assert.throws(() => requests.save(request),/no longer active/);
    for (const token of ['claimed','interrupted']) {
      assert.equal(requests.get(token),undefined);
      const row = db.prepare('SELECT status,payload,diagnostic FROM folder_requests WHERE token=?').get(token)!;
      assert.equal(row.status,token);
      assert.equal(row.diagnostic,'original diagnostic');
      if (token === 'claimed') assert.equal(JSON.parse(String(row.payload)).start.task.text,'/skill:prepared\n\ntask');
    }
    assert.equal(db.prepare("SELECT payload FROM folder_requests WHERE token='terminal'").get()!.payload,'{}');
  } finally {
    db.close();
    await rm(directory,{recursive:true,force:true});
  }
});

// Permanent: failed persisted-intent conversion must roll back every row and retain
// original diagnostics. Live upgrade success cannot cover partial migration failure.
test('folder payload conversion failure rolls back the entire upgrade', () => {
  const db = new DatabaseSync(':memory:');
  try {
    initializeDatabase(db);
    db.exec('PRAGMA user_version=14');
    const original = JSON.stringify(legacy('valid'));
    const insert = db.prepare("INSERT INTO folder_requests VALUES(1,?,'waiting',?,?)");
    insert.run('valid',original,'saved diagnostic');
    insert.run('broken','{','parse diagnostic');
    assert.throws(() => initializeDatabase(db),SyntaxError);
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version,14);
    assert.equal(db.prepare("SELECT payload FROM folder_requests WHERE token='valid'").get()!.payload,original);
    assert.equal(db.prepare("SELECT diagnostic FROM folder_requests WHERE token='broken'").get()!.diagnostic,'parse diagnostic');
  } finally { db.close(); }
});
