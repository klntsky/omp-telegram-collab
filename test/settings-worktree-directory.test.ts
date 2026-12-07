import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Context } from 'grammy';
import { Store } from '../src/store.js';
import { SettingsPanelStore, type SettingsAccessDependencies } from '../src/bot/settings-panel-store.js';
import { SettingsMutations, type SettingsMutationDependencies } from '../src/bot/settings-mutations.js';
import type { SettingsPanel } from '../src/bot/types.js';

// Permanent invariants: persisted prompts retain ownership and stale replies cannot mutate settings.
test('worktree path input survives panel reload and retires only its own replies', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const deps = {id:()=>1,store} as SettingsAccessDependencies;
  const panels = new SettingsPanelStore(deps);
  const panel: SettingsPanel = {token:'panel',chatId:-1,destination:{kind:'topic',chatId:-1,threadId:4},messageId:12,instanceId:1,revision:1,offset:0,choices:[],changes:new Map(),worktreeDirectoryInput:true,retiredMessageIds:[11]};
  panels.save(panel);
  const restarted = new SettingsPanelStore(deps);
  assert.equal(restarted.load('panel')!.worktreeDirectoryInput, true);
  const reply = (messageId:number, threadId=4, botId=1) => ({chat:{id:-1},from:{id:2,is_bot:false},message:{message_id:20,message_thread_id:threadId,text:'new/root',reply_to_message:{message_id:messageId,from:{id:botId}}}} as unknown as Context);
  assert.equal(restarted.replyPanel(reply(12))!.worktreeDirectoryInput,true);
  assert.equal(restarted.replyPanel(reply(11))!.worktreeDirectoryInput,false);
  assert.equal(restarted.replyPanel(reply(12,5)),undefined);
  assert.equal(restarted.replyPanel(reply(12,4,3)),undefined);
  assert.equal(restarted.replyPanel(reply(10)),undefined);
  panel.worktreeDirectoryInput = false;
  panel.folderInputEnded = true;
  panels.save(panel);
  assert.equal(restarted.replyPanel(reply(12))!.worktreeDirectoryInput,false);
});

test('invalid root replies cannot reach configuration access or persistence', async () => {
  const mutations = new SettingsMutations({} as SettingsMutationDependencies);
  for (const text of ['', '  ', 'bad\0path']) {
    await assert.rejects(mutations.saveReply({message:{text}} as Context, {worktreeDirectoryInput:true} as SettingsPanel), /nonempty path/);
  }
});
