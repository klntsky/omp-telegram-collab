import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse, stringify } from 'yaml';
import { emptyConfig, readConfig, writeConfig } from '../src/config.js';
import { migrateConfig } from '../src/config-migrations.js';

// Permanent invariants: published configurations upgrade without read-side writes or data loss.
test('legacy documents migrate purely and write v2 while preserving assignments and permissions', async t => {
  const dir = await mkdtemp('/dev/shm/omp-config-migration-');
  t.after(() => rm(dir, {recursive:true,force:true}));
  const path = join(dir, 'config.yaml');
  const {configPath: _, ...document} = emptyConfig(path);
  document.bots = [{id:1,token:'1:token'}, {id:2,token:'2:other'}];
  document.instances = [{id:1,defaultDir:dir,chats:[
    {botId:1,chatId:-1,all_messages_are_prompts:false,users_can_propose_prompts:true,create_topic_worktrees:true,folder_options:['nested/project'],default_new_topic_skills:['Review'],default_model_preset:'Fast',typing_indicators:'inference'},
    {botId:2,chatId:-2,worktree_directory:'/absolute/root'},
  ]}, {id:2,defaultDir:dir,chats:[]}];
  for (const version of [undefined, 1]) {
    const legacy = {...document,...(version === undefined ? {} : {version})};
    const original = structuredClone(legacy);
    migrateConfig(legacy);
    assert.deepEqual(legacy, original);
    const source = stringify(legacy);
    await writeFile(path, source, {mode:0o640});
    await chmod(path, 0o440);
    const loaded = readConfig(path);
    assert.equal(await readFile(path, 'utf8'), source);
    assert.equal((await stat(path)).mode & 0o777, 0o440);
    assert.equal(loaded.instances[0]!.chats[0]!.worktree_directory, 'worktrees');
    assert.equal(loaded.instances[0]!.chats[1]!.worktree_directory, '/absolute/root');
    await chmod(path, 0o640);
    writeConfig(loaded);
    assert.equal(parse(await readFile(path,'utf8')).version, 2);
    assert.equal((await stat(path)).mode & 0o777, 0o640);
    assert.deepEqual(readConfig(path), loaded);
    const saved = await readFile(path,'utf8');
    loaded.instances[0]!.chats[0]!.worktree_directory = 'bad\0root';
    assert.throws(() => writeConfig(loaded));
    assert.equal(await readFile(path,'utf8'), saved);
  }
});

test('worktree roots reject invalid values and preserve relative and absolute paths per chat', async t => {
  const dir = await mkdtemp('/dev/shm/omp-config-roots-');
  t.after(() => rm(dir,{recursive:true,force:true}));
  const path = join(dir,'config.yaml');
  const config = emptyConfig(path);
  config.bots = [{id:1,token:'1:token'}];
  config.instances = [{id:1,defaultDir:dir,chats:[{botId:1,chatId:-1},{botId:1,chatId:-2}]}];
  const chat = config.instances[0]!.chats[0]!;
  for (const root of ['', '   ', 'bad\0root']) {
    chat.worktree_directory = root;
    assert.throws(() => writeConfig(config));
  }
  for (const root of ['../custom roots', '/absolute/<root>&', ' nested ']) {
    chat.worktree_directory = root;
    writeConfig(config);
    const loaded = readConfig(path).instances[0]!.chats;
    assert.equal(loaded[0]!.worktree_directory, root);
    assert.equal(loaded[1]!.worktree_directory, 'worktrees');
  }
  const {configPath: _, ...document} = config;
  await writeFile(path,stringify({...document,version:3}));
  assert.throws(() => readConfig(path));
});
