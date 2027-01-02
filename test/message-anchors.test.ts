import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store, type MessageAnchor } from '../src/store.js';
import { initializeDatabase } from '../src/migrations.js';

const topic = {botId:1,chatId:-100,threadId:42,instanceId:1,cwd:'/fixture'};
const sender = 'Telegram @fixture_bot';
const target = (ompSessionId: string, entryId: string) => ({ompSessionId,entryId});

// Permanent: Receipt aliases and chunk identity must survive restart without
// confusing a fork's copied entries with the original conversation.
// Live recovery does not exercise a published database upgrade across reopen.
test('message anchors preserve receipt aliases and exact native identity across disk reopen', async () => {
  const directory = await mkdtemp(join('/dev/shm', 'omp-message-anchors-'));
  const filename = join(directory, 'telegram.sqlite');
  let store = new Store(filename);
  try {
    const session = store.createSession(topic, 'Anchors');
    const content = {text:'Accepted task'};
    store.recordPromptMessageAlias(session.id, 100, 101);
    store.recordPromptMessageAlias(session.id, 100, 102);
    store.recordPromptSubmission(session.id, 'omp-original', sender, content, 100);
    store.close();
    store = new Store(filename);
    const boundary = store.beginPromptReceiptSnapshot(session.id, 'omp-original');
    const prompt = target('omp-original', 'prompt-entry');
    store.recordPromptReceipt(session.id, prompt, sender, content, boundary);
    const answer: MessageAnchor = {...target('omp-original', 'answer-entry'),kind:'assistant',partIndex:0};
    store.replies.stage(session.id, answer.ompSessionId, answer.entryId, ['first','second'], 100, 0);
    for (const messageId of [200,201]) {
      const reply = store.replies.pending(session.id)[0]!;
      store.replies.confirm(reply, topic.chatId, messageId);
    }
    // The v12 upgrade must preserve aliases and confirmed chunk identity;
    // pending delivery and failed upgrades are exercised separately below.
    store.db.exec(`ALTER TABLE message_anchors ADD COLUMN parent_entry_id TEXT;
      ALTER TABLE replies ADD COLUMN parent_entry_id TEXT;
      UPDATE message_anchors SET parent_entry_id='wire-parent';
      UPDATE replies SET parent_entry_id='wire-parent';
      ALTER TABLE sessions DROP COLUMN worktree_policy_cwd;
      PRAGMA user_version=12`);
    store.advanceSessionGeneration(session.id);
    store.close();
    store = new Store(filename);
    for (const messageId of [100,101,102])
      assert.deepEqual(store.getMessageAnchor(session.id, 'omp-original', topic.chatId, messageId), {...prompt,kind:'collab-prompt',partIndex:0});
    assert.deepEqual(store.getMessageAnchor(session.id, 'omp-original', topic.chatId, 200), answer);
    assert.deepEqual(store.getMessageAnchor(session.id, 'omp-original', topic.chatId, 201), {...answer,partIndex:1});
    store.replies.stage(session.id, 'omp-original', 'answer-entry', ['duplicate'], 100, 1);
    assert.deepEqual(store.replies.pending(session.id), []);
    store.replies.stage(session.id, 'omp-fork', 'answer-entry', ['new'], 100, 1);
    assert.equal(store.replies.pending(session.id)[0]?.ompSessionId, 'omp-fork');
    assert.equal(store.getMessageAnchor(session.id, 'omp-fork', topic.chatId, 100), undefined);
    assert.deepEqual(store.recordPromptReceipt(session.id, prompt, sender, content), {fresh:false,messageId:100});
  } finally {
    store.close();
    await rm(directory, {recursive:true,force:true});
  }
});

// Permanent: Entry identity is scoped to the native conversation and Telegram
// owner; changing entry, kind or chunk must not overwrite an existing anchor.
// Live delivery does not deliberately corrupt its own alias bookkeeping.
test('message anchors isolate native sessions, topics and chats and reject conflicting targets atomically', () => {
  const store = new Store(':memory:');
  try {
    const session = store.createSession(topic, 'Original');
    const other = store.createSession({...topic,botId:2}, 'Other bot');
    const content = {text:'Same prompt'};
    for (const ompSessionId of ['omp-one','omp-two'])
      store.recordPromptSubmission(session.id, ompSessionId, sender, content, 100);
    const first = target('omp-one', 'same-entry');
    const second = target('omp-two', 'same-entry');
    store.recordPromptReceipt(session.id, first, sender, content);
    store.recordPromptReceipt(session.id, second, sender, content);
    assert.deepEqual(store.getMessageAnchor(session.id, 'omp-one', topic.chatId, 100), {...first,kind:'collab-prompt',partIndex:0});
    assert.deepEqual(store.getMessageAnchor(session.id, 'omp-two', topic.chatId, 100), {...second,kind:'collab-prompt',partIndex:0});
    assert.equal(store.getMessageAnchor(other.id, 'omp-one', topic.chatId, 100), undefined);
    assert.equal(store.getMessageAnchor(session.id, 'omp-one', topic.chatId - 1, 100), undefined);
    const existing: MessageAnchor = {...target('omp-one', 'assistant-entry'),kind:'assistant',partIndex:0};
    store.recordMessageAnchor(session.id, topic.chatId, 201, existing);
    store.recordMessageAnchor(session.id, topic.chatId, 201, existing);
    for (const conflict of [
      {...existing,entryId:'different-entry'},
      {...existing,kind:'collab-prompt' as const},
      {...existing,partIndex:1},
    ]) assert.throws(() => store.recordMessageAnchor(session.id, topic.chatId, 201, conflict), /Conflicting message anchor/);
    store.recordPromptMessageAlias(session.id, 200, 201);
    store.recordPromptSubmission(session.id, 'omp-one', sender, content, 200);
    const receipt = target('omp-one', 'conflicting-receipt');
    assert.throws(() => store.recordPromptReceipt(session.id, receipt, sender, content), /Conflicting message anchor/);
    assert.equal(store.getMessageAnchor(session.id, 'omp-one', topic.chatId, 200), undefined);
    assert.deepEqual(store.getMessageAnchor(session.id, 'omp-one', topic.chatId, 201), existing);
    assert.equal(store.db.prepare('SELECT entry_id FROM prompt_receipts WHERE entry_id=?').get(receipt.entryId), undefined);
    assert.equal(Number(store.db.prepare('SELECT message_id FROM prompt_submissions WHERE session_id=?').get(session.id)?.message_id), 200);
  } finally { store.close(); }
});

// Permanent: Ambiguous admissions and foreign senders cannot claim Telegram
// aliases; later unambiguous local admissions must still correlate.
// Live recovery does not create ambiguous or foreign receipt correlations.
test('message anchors never resolve ambiguous or foreign prompt receipts through aliases', () => {
  const store = new Store(':memory:');
  try {
    const session = store.createSession(topic, 'Ambiguous');
    const content = {text:'Repeated task'};
    store.recordPromptMessageAlias(session.id, 100, 101);
    store.recordPromptSubmission(session.id, 'omp-one', sender, content, 100);
    store.beginPromptReceiptSnapshot(session.id, 'omp-one');
    store.recordPromptSubmission(session.id, 'omp-one', sender, content, 102);
    store.recordPromptReceipt(session.id, target('omp-one', 'receipt-one'), sender, content);
    store.recordPromptReceipt(session.id, target('omp-one', 'receipt-two'), sender, content);
    store.recordPromptReceipt(session.id, target('omp-one', 'foreign-receipt'), 'Web participant', content);
    for (const messageId of [100,101,102])
      assert.equal(store.getMessageAnchor(session.id, 'omp-one', topic.chatId, messageId), undefined);
    store.recordPromptSubmission(session.id, 'omp-one', sender, content, 103);
    const recovered = target('omp-one', 'unambiguous-entry');
    store.recordPromptReceipt(session.id, recovered, sender, content);
    assert.deepEqual(store.getMessageAnchor(session.id, 'omp-one', topic.chatId, 103), {...recovered,kind:'collab-prompt',partIndex:0});
  } finally { store.close(); }
});

// Permanent: Failed chunk checkpoints roll back both delivery progress and
// anchors, and restart retains the original retry payload and chunk identity.
// Live retry workflows do not exercise disk reopen at each chunk checkpoint.
test('reply checkpoints roll back atomically and unconfirmed chunks retry after reopen', async () => {
  const directory = await mkdtemp(join('/dev/shm', 'omp-reply-checkpoints-'));
  const filename = join(directory, 'telegram.sqlite');
  let store = new Store(filename);
  try {
    const session = store.createSession(topic, 'Checkpoints');
    store.replies.stage(session.id, 'omp', 'answer', ['one','two'], 100, 0);
    store.replies.stage(session.id, 'omp', 'historical', ['old'], undefined, 0, true);
    const first = store.replies.pending(session.id)[0]!;
    store.recordMessageAnchor(session.id, topic.chatId, 200,
      {...target('omp', 'occupied'),kind:'assistant',partIndex:0});
    assert.throws(() => store.replies.confirm(first, topic.chatId, 200), /UNIQUE constraint failed/);
    assert.deepEqual(store.db.prepare('SELECT next_part,state FROM replies WHERE entry_id=?').get('answer'),
      {__proto__:null,next_part:0,state:'pending'});
    const diagnostic = 'Original rejection\nwith details';
    store.replies.fail(first, new Error(diagnostic));
    assert.equal(store.db.prepare('SELECT error FROM replies WHERE entry_id=?').get('answer')?.error, diagnostic);
    store.replies.confirm(first, topic.chatId, 201);
    const second = store.replies.pending(session.id)[0]!;
    assert.equal(second.nextPart, 1);
    const lostResponse = 'Original transport failure\nresponse unavailable';
    store.replies.fail(second, new Error(lostResponse));
    const retryAfter = Date.now() + 30000;
    store.replies.defer(session.id, retryAfter);
    store.replies.defer(session.id, retryAfter - 1000);
    store.close();
    store = new Store(filename);
    assert.equal(store.replies.retryAfter(session.id), retryAfter);
    assert.equal(store.replies.retryAfter('absent-session'), 0);
    const recovered = store.replies.pending(session.id)[0]!;
    assert.equal(recovered.nextPart, 1);
    assert.equal(recovered.replyTo, 100);
    assert.deepEqual(recovered.parts, ['one', 'two']);
    assert.equal(store.db.prepare('SELECT error FROM replies WHERE entry_id=?').get('answer')?.error, lostResponse);
    assert.deepEqual(store.getMessageAnchor(session.id, 'omp', topic.chatId, 201),
      {...target('omp', 'answer'),kind:'assistant',partIndex:0});
    store.replies.stage(session.id, 'omp', 'answer', ['replacement'], 100, 1);
    assert.deepEqual(store.replies.pending(session.id), [recovered]);
    store.replies.confirm(recovered, topic.chatId, 202);
    assert.deepEqual(store.replies.pending(session.id), []);
    assert.deepEqual(store.getMessageAnchor(session.id, 'omp', topic.chatId, 202),
      {...target('omp', 'answer'),kind:'assistant',partIndex:1});
    assert.throws(() => store.replies.confirm(recovered, topic.chatId, 203), /Reply checkpoint changed/);
    store.replies.stage(session.id, 'omp', 'obsolete', ['part'], undefined, 1);
    store.replies.discard(store.replies.pending(session.id)[0]!);
    assert.deepEqual(store.replies.pending(session.id), []);
  } finally {
    store.close();
    await rm(directory, {recursive:true,force:true});
  }
});

// Permanent: A failed schema upgrade must roll back already-applied DDL and
// preserve delivery/provenance state; a later successful upgrade retains it.
// Normal recovery cannot exercise a schema failure after the first DDL change.
test('anchor identity migration rolls back atomically and preserves pending delivery', () => {
  const store = new Store(':memory:');
  try {
    const session = store.createSession(topic, 'Upgrade');
    const anchor: MessageAnchor = {...target('omp', 'prompt'),kind:'collab-prompt',partIndex:0};
    store.recordMessageAnchor(session.id, topic.chatId, 100, anchor);
    store.replies.stage(session.id, 'omp', 'answer', ['first','second'], 100, 0);
    const reply = store.replies.pending(session.id)[0]!;
    store.replies.confirm(reply, topic.chatId, 200);
    const pending = store.replies.pending(session.id);
    store.db.exec(`ALTER TABLE message_anchors ADD COLUMN parent_entry_id TEXT;
      ALTER TABLE replies ADD COLUMN parent_entry_id TEXT;
      UPDATE message_anchors SET parent_entry_id='wire-parent';
      UPDATE replies SET parent_entry_id='wire-parent';
      CREATE VIEW upgrade_dependency AS SELECT parent_entry_id FROM replies;
      ALTER TABLE sessions DROP COLUMN worktree_policy_cwd;
      PRAGMA user_version=12`);
    assert.throws(() => initializeDatabase(store.db), /parent_entry_id/);
    assert.equal(store.db.prepare('PRAGMA user_version').get()?.user_version, 12);
    assert.equal(store.db.prepare('SELECT parent_entry_id FROM message_anchors WHERE message_id=100').get()?.parent_entry_id, 'wire-parent');
    assert.equal(store.db.prepare('SELECT * FROM upgrade_dependency').get()?.parent_entry_id, 'wire-parent');
    assert.deepEqual(store.getMessageAnchor(session.id, 'omp', topic.chatId, 100), anchor);
    assert.deepEqual(store.replies.pending(session.id), pending);
    store.db.exec('DROP VIEW upgrade_dependency');
    initializeDatabase(store.db);
    assert.equal(store.db.prepare('PRAGMA user_version').get()?.user_version, 14);
    assert.deepEqual(store.getMessageAnchor(session.id, 'omp', topic.chatId, 100), anchor);
    assert.deepEqual(store.replies.pending(session.id), pending);
    store.recordMessageAnchor(session.id, topic.chatId, 100, anchor);
    store.replies.confirm(store.replies.pending(session.id)[0]!, topic.chatId, 201);
    assert.deepEqual(store.getMessageAnchor(session.id, 'omp', topic.chatId, 201),
      {...target('omp', 'answer'),kind:'assistant',partIndex:1});
  } finally { store.close(); }
});
