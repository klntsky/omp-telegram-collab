import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Bot } from 'grammy';
import { Store } from '../../src/store.js';
import { PromptPreparation } from '../../src/bot/prompt-preparation.js';
import { PromptWorker } from '../../src/bot/prompt-worker.js';
import type { TopicSession } from '../../shared/contracts.js';
import { emptyConfig, writeConfig } from '../../src/config.js';
import { OmpRuntime } from '../../src/runtime.js';
import { hostLifecyclePath, hostSupervisorPath } from '../../src/host-assets.js';
import { SessionRetiringError } from '../../src/runtime/types.js';
import { WorktreePreparationError } from '../../src/runtime/worktree.js';
import { bounded, waitUntil } from '../e2e/helpers/async.js';
import { setupOmpEnvironment } from '../e2e/helpers/omp-environment.js';

// Permanent: relocation must exclude concurrent admission and an unpublished
// supervisor holding history ownership; authorization refusal must release its
// admission fence. A native branch collision must be distinguished from ambiguous
// relocation failures without changing the rejected session's binding. Failed
// process creation must retain its OS error so the same operation remains retryable.
// An extension-defined persisted model must survive native relocation; built-in
// model fixtures cannot catch accidentally disabling provider registration.
test('worktree preparation excludes concurrent writers and releases its admission fence after authorization failure', { timeout: 120000 }, async t => {
  const cleanup: Array<() => unknown | Promise<unknown>> = [];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const close of cleanup.reverse()) {
      try { await bounded(Promise.resolve().then(close), AbortSignal.timeout(30000)); }
      catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, errors.map(String).join('\n'));
  });
  const omp = await setupOmpEnvironment({
    signal: t.signal, diagnostic: t.diagnostic.bind(t),
    after: ((close: () => unknown | Promise<unknown>) => { cleanup.push(close); }) as TestContext['after'],
  }, { scenarios: [] });
  const extension = join(omp.dataDir, 'native-provider.mjs');
  await writeFile(extension, `export default function (pi) {
    pi.registerProvider("native-extension", {
      baseUrl: ${JSON.stringify(omp.provider.baseUrl)}, apiKey: "fixture-extension-key",
      api: "openai-completions",
      models: [{id: "extension-model", name: "Extension Model", reasoning: false,
        input: ["text"], cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
        contextWindow: 128000, maxTokens: 1024}],
    });
  }`);
  const args = [...omp.args, '--extension', extension];
  args[args.indexOf('--model') + 1] = 'native-extension/extension-model';
  const config = emptyConfig(join(omp.dataDir, 'config.yaml'));
  config.dataDir = omp.dataDir;
  config.instances = [{ id: 1, defaultDir: omp.workspace, chats: [] }];
  config.omp = { executable: omp.executable, args: [...args, '--no-skills'], maxSessions: 1, startupTimeoutMs: 60000 };
  const runtime = new OmpRuntime(config);
  writeConfig(config);
  const session: TopicSession = {
    id: randomUUID(), instanceId: 1, botId: 1, chatId: 1, threadId: 1, cwd: omp.workspace,
    name: 'Dormant worktree', runtime: { kind: 'managed' }, status: 'open', createdAt: Date.now(),
  };
  cleanup.push(async () => { try { await runtime.kill(session); } finally { await runtime.close(); } });
  // This test exercises the existing-history route, including header-only sessions.
  const initialDirectory = join(omp.dataDir, 'sessions', session.id);
  await mkdir(initialDirectory, { recursive: true });
  await writeFile(join(initialDirectory, 'history.jsonl'), `${JSON.stringify({
    type: 'session', version: 3, id: randomUUID(), timestamp: new Date().toISOString(), cwd: session.cwd,
  })}\n`);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const diagnostic = new Error('Native worktree authorization revoked before relocation');
  const switching = runtime.worktree(session, 'blocked-worktree', async () => {
    if (!await runtime.existingBinding(session)) return;
    entered.resolve();
    await resume.promise;
    throw diagnostic;
  });
  const rejected = assert.rejects(switching, error => error === diagnostic);
  cleanup.push(async () => { resume.resolve(); await rejected; });
  await bounded(Promise.race([entered.promise, rejected]), AbortSignal.any([t.signal, AbortSignal.timeout(config.omp.startupTimeoutMs)]));
  await assert.rejects(runtime.ensure(session), SessionRetiringError);
  await assert.rejects(runtime.worktree(session, 'concurrent-worktree'), /OMP runtime is stopping/);
  resume.resolve();
  await rejected;
  const original = await runtime.existingBinding(session);
  assert.ok(original);
  const directory = join(omp.dataDir, 'sessions', session.id);
  const pin = JSON.parse(await readFile(join(directory, 'binding.json'), 'utf8')) as { sessionFile: string };
  const marker = join(omp.dataDir, 'unpublished-host.pid');
  const gate = join(omp.dataDir, 'unpublished-omp');
  await writeFile(gate, `#!/bin/sh\nprintf '%s' "$$" > '${marker}'\nkill -STOP "$$"\nexec '${omp.executable}' "$@"\n`, { mode: 0o700 });
  const supervisor = spawn(process.execPath, [
    hostSupervisorPath, gate, ...config.omp.args, '--cwd', session.cwd,
    '--session-dir', directory, '--resume', pin.sessionFile, '--extension', hostLifecyclePath,
  ], { cwd: session.cwd, env: { ...process.env, OMP_TELEGRAM_SESSION_DIR: directory }, stdio: 'ignore' });
  const exited = once(supervisor, 'exit');
  void exited.catch(error => omp.log('native.unpublished-host.exit.failure', String(error)));
  let pausedPid: number | undefined;
  cleanup.push(async () => {
    if (supervisor.exitCode !== null || supervisor.signalCode !== null) return;
    if (pausedPid !== undefined) process.kill(pausedPid, 'SIGKILL');
    else supervisor.kill('SIGKILL');
    await exited;
  });
  const startup = waitUntil(async () => {
    try { return Number(await readFile(marker, 'utf8')); }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    }
  }, pid => pid !== undefined && pid > 1, AbortSignal.any([t.signal, AbortSignal.timeout(config.omp.startupTimeoutMs)]));
  pausedPid = await Promise.race([startup, exited.then(() => { throw new Error('Unpublished host exited before reaching its startup gate'); })]);
  await assert.rejects(runtime.worktree(session, 'prepared-worktree'), error => {
    assert.ok(error instanceof Error && 'errcode' in error && error.errcode === 5);
    t.diagnostic(error.message);
    return true;
  });
  assert.equal(await omp.git(omp.workspace, 'for-each-ref', '--format=%(refname)', 'refs/heads/prepared-worktree'), '');
  process.kill(pausedPid!, 'SIGKILL');
  await exited;
  // Permanent: shutdown at native admission must preserve the queued task and
  // content across recovery, unlike a post-spawn uncertain mutation.
  const store = new Store(':memory:');
  const shutdown = new AbortController();
  const reason = new Error('Shutdown before native mutation');
  const pending = store.createSession({
    botId: 1, chatId: -100, threadId: 2, instanceId: 1, cwd: omp.workspace,
  }, 'Pending cancellation', undefined, {
    prompt: {messageId: 1, userId: 1, authorityUserId: 1,
      content: {text: 'Preserve this task'}, preparation: {automaticWorktree: true}},
  });
  store.finishSessionPreparation(pending.id);
  const options = {config, store, runtime};
  const preparation = new PromptPreparation({
    options, bot: new Bot('1:test'), token: '1:test', id: () => 1,
    stopped: () => false, authorize: async () => {}, currentAdmin: async () => true,
    requireSessionAssignment: () => {}, dropListener: () => {}, replyPresetText: async () => {},
  });
  let authorizations = 0;
  const worker = new PromptWorker({
    options, shutdown: shutdown.signal, stopped: () => false, sessionAssigned: () => true,
    authorizeQueued: async () => {
      if (++authorizations === 2) { shutdown.abort(reason); throw reason; }
    },
    createTopicWorktree: preparation.createTopicWorktree.bind(preparation),
    prepareQueuedPrompt: preparation.prepareQueuedPrompt.bind(preparation),
    reportQueuedFailure: preparation.reportQueuedFailure.bind(preparation),
    uploadDocuments: preparation.uploadDocuments.bind(preparation),
    listen: async () => { throw new Error('Cancelled task reached host admission'); },
    listener: () => undefined, sendPrompt: () => { throw new Error('Cancelled task reached submission'); },
    prepareContent: async (_session, content) => content, scheduleReconnect: () => {},
    dropListener: () => {}, requestCapacity: async () => {},
  });
  try {
    await worker.drain(pending);
    const retained = store.promptQueue.first(pending.id)!;
    assert.equal(retained.content.text, 'Preserve this task');
    assert.deepEqual(retained.preparation, {automaticWorktree: true, worktreeAttempted: false});
  } finally { await worker.close(); store.close(); }
  const retryRoot = join(omp.dataDir, 'bound-retry');
  config.instances[0]!.chats = [{botId: session.botId, chatId: session.chatId, worktree_directory: retryRoot}];
  try {
    await assert.rejects(runtime.worktree(session, 'prepared-worktree', async () => {
      try { await lstat(retryRoot); }
      catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
        throw error;
      }
      config.omp.executable = join(omp.dataDir, 'missing-omp');
    }), error => error instanceof Error && !(error instanceof WorktreePreparationError) &&
      'code' in error && error.code === 'ENOENT');
  } finally { config.omp.executable = omp.executable; }
  await runtime.worktree(session, 'prepared-worktree');
  await omp.assertWorktree(session, 'prepared-worktree');
  assert.equal((await runtime.existingBinding(session))?.sessionId, original.sessionId);
  assert.equal(await runtime.isRunning(session), false);
  const collision = {...session, id: randomUUID().replaceAll('-', ''), cwd: omp.workspace};
  await assert.rejects(runtime.worktree(collision, 'prepared-worktree'), error =>
    error instanceof WorktreePreparationError && error.outcome === 'rejected');
  assert.equal(collision.cwd, omp.workspace);
  const relocated = JSON.parse(await readFile(join(directory, 'binding.json'), 'utf8')) as {sessionFile: string};
  const history = (await readFile(relocated.sessionFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(history.findLast(entry => entry.type === 'model_change')?.model, 'native-extension/extension-model');
  await omp.assertWorktree(session, 'prepared-worktree');
  const binding = await runtime.ensure(session);
  assert.equal(binding.sessionId, original.sessionId);
  await runtime.kill(session);
  const forked = {...session, id: randomUUID(), name: 'Forked worktree history'};
  const forkReservation = await runtime.reserveSession();
  forkReservation.bind(forked.id);
  try { await runtime.fork(session, forked); }
  finally { forkReservation.release(); }
  const forkIdentity = (await runtime.existingBinding(forked))?.sessionId;
  assert.ok(forkIdentity);
  assert.notEqual(forkIdentity, original.sessionId);
  await runtime.worktree(forked, 'fork/history');
  assert.equal(forked.cwd, join(retryRoot, 'fork', 'history'));
  assert.equal((await runtime.existingBinding(forked))?.sessionId, forkIdentity);
  const forkPin = JSON.parse(await readFile(join(omp.dataDir, 'sessions', forked.id, 'binding.json'), 'utf8'));
  const forkHistory = (await readFile(forkPin.sessionFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(forkHistory.findLast(entry => entry.type === 'model_change')?.model, 'native-extension/extension-model');
  await runtime.worktree(forked);
  const firstAutomatic = forked.cwd;
  await runtime.worktree(forked);
  assert.notEqual(forked.cwd, firstAutomatic);
  assert.equal((await runtime.existingBinding(forked))?.sessionId, forkIdentity);
});

// Permanent native protocol regression: an unbound topic must create its checkout
// without discovering providers, loading extensions or launching an agent.
test('fresh worktree creates native history only in its final directory without model discovery', { timeout: 60000 }, async t => {
  const omp = await setupOmpEnvironment(t, { scenarios: [] });
  const extension = join(omp.dataDir, 'must-not-load.mjs');
  await writeFile(extension, 'throw new Error("fresh worktree loaded agent extension");');
  const config = emptyConfig(join(omp.dataDir, 'fresh-config.yaml'));
  config.dataDir = omp.dataDir;
  config.instances = [{ id: 1, defaultDir: omp.workspace, chats: [] }];
  config.omp = {
    executable: omp.executable,
    args: [...omp.args.filter(arg => arg !== '--no-extensions'), '--model', 'nonexistent-provider/nonexistent-model', '--extension', extension],
    maxSessions: 1, startupTimeoutMs: 30000,
  };
  const runtime = new OmpRuntime(config);
  writeConfig(config);
  t.after(() => runtime.close());
  const session: TopicSession = {
    id: randomUUID(), instanceId: 1, botId: 1, chatId: 1, threadId: 1, cwd: omp.workspace,
    name: 'Fresh native worktree', runtime: { kind: 'managed' }, status: 'open', createdAt: Date.now(),
  };
  const denied = new Error('Fresh worktree authorization denied');
  await assert.rejects(runtime.worktree(session, 'fresh-native', async () => { throw denied; }), error => error === denied);
  assert.equal(await runtime.existingBinding(session), undefined);
  await assert.rejects(runtime.worktree(session, 'main'), error => error instanceof WorktreePreparationError && error.outcome === 'rejected');
  assert.equal(session.cwd, omp.workspace);
  assert.equal(await runtime.existingBinding(session), undefined);
  const orphan = { ...session, id: randomUUID() };
  const orphanDirectory = join(omp.dataDir, 'sessions', orphan.id);
  await mkdir(orphanDirectory, { recursive: true });
  const orphanBytes = '{"type":"session","id":"orphan","cwd":"do-not-rewrite"}\n';
  await writeFile(join(orphanDirectory, 'unbound.jsonl'), orphanBytes);
  await assert.rejects(runtime.worktree(orphan, 'orphan-must-not-create'), /Unpinned managed histories require explicit recovery/);
  assert.equal(await readFile(join(orphanDirectory, 'unbound.jsonl'), 'utf8'), orphanBytes);
  await runtime.worktree(session, `fresh-native-${session.id}`);
  assert.notEqual(session.cwd, omp.workspace);
  assert.equal(session.cwd, join(omp.workspace, 'worktrees', `fresh-native-${session.id}`));
  const binding = await runtime.existingBinding(session);
  assert.ok(binding);
  const pin = JSON.parse(await readFile(join(omp.dataDir, 'sessions', session.id, 'binding.json'), 'utf8'));
  const header = JSON.parse((await readFile(pin.sessionFile, 'utf8')).trim());
  assert.equal(header.cwd, session.cwd);
  assert.equal(header.id, pin.sessionId);
  // Confirmed no-spawn failure is retryable; configured aliases stay supported.
  const retryBase = join(omp.dataDir, 'retry-native-base');
  config.instances[0]!.chats = [{botId: 1, chatId: 1, worktree_directory: retryBase}];
  const retry = { ...session, id: randomUUID(), cwd: omp.workspace };
  await assert.rejects(runtime.worktree(retry, `retry-${retry.id}`, async () => {
    try { await lstat(retryBase); }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
      throw error;
    }
    config.omp.executable = join(omp.dataDir, 'missing-native-executable');
  }), error => error instanceof Error && !(error instanceof WorktreePreparationError) && 'code' in error && error.code === 'ENOENT');
  config.omp.executable = omp.executable;
  await assert.rejects(readFile(join(omp.dataDir, 'sessions', retry.id, 'worktree-attempt.json')), { code: 'ENOENT' });
  await runtime.worktree(retry, `retry-${retry.id}`);
  assert.ok(await runtime.existingBinding(retry));
  const alias = join(omp.dataDir, 'native-base-alias');
  await symlink(retryBase, alias, 'dir');
  config.instances[0]!.chats = [{botId: 1, chatId: 1, worktree_directory: alias}];
  const aliased = { ...session, id: randomUUID(), cwd: omp.workspace };
  // Native Git creation canonicalizes its result:
  // https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/worktree/git.ts
  await runtime.worktree(aliased, `aliased-${aliased.id}`);
  assert.equal(aliased.cwd, join(retryBase, `aliased-${aliased.id}`));
  assert.ok(await runtime.existingBinding(aliased));
  // Failed native hooks preserve their checkout. A direct retry reaches native
  // collision handling, never reruns the hook or removes its artifacts.
  const hookLog = join(omp.dataDir, 'post-checkout.log');
  await writeFile(join(omp.workspace, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\nprintf 'hook\\n' >> '${hookLog}'\nexit 9\n`, { mode: 0o700 });
  const failed = { ...session, id: randomUUID(), cwd: omp.workspace };
  await assert.rejects(runtime.worktree(failed, `hook-failure-${failed.id}`), error => error instanceof WorktreePreparationError && error.outcome === 'uncertain');
  const destination = join(retryBase, `hook-failure-${failed.id}`);
  const registered = await omp.git(omp.workspace, 'worktree', 'list', '--porcelain');
  assert.ok(registered.includes(`worktree ${destination}\n`) || registered.includes(`worktree ${join(alias, `hook-failure-${failed.id}`)}\n`));
  await assert.rejects(runtime.worktree(failed, `hook-failure-${failed.id}`), error => error instanceof WorktreePreparationError && error.outcome === 'rejected');
  assert.equal(await readFile(hookLog, 'utf8'), 'hook\n');
  assert.equal(await runtime.existingBinding(failed), undefined);
  await rm(join(omp.workspace, '.git', 'hooks', 'post-checkout'));
  config.instances[0]!.chats = [
    {botId: 1, chatId: 1, worktree_directory: 'relative-root'},
    {botId: 1, chatId: 2, worktree_directory: retryBase},
  ];
  const relative = {...session, id: randomUUID(), cwd: omp.workspace};
  await runtime.worktree(relative, 'feature/nested');
  assert.equal(relative.cwd, join(omp.workspace, 'relative-root', 'feature', 'nested'));
  const absolute = {...session, id: randomUUID(), chatId: 2, cwd: omp.workspace};
  await runtime.worktree(absolute, 'other/nested');
  assert.equal(absolute.cwd, join(retryBase, 'other', 'nested'));
  const malicious = {...session, id: randomUUID(), cwd: omp.workspace};
  for (const branch of ['../escape', '/absolute', 'nested/../../escape', 'bad..branch', '@{-1}']) {
    await assert.rejects(runtime.worktree(malicious, branch));
  }
  await assert.rejects(lstat(join(omp.dataDir, 'sessions', malicious.id)), {code: 'ENOENT'});
  await symlink(retryBase, join(omp.workspace, 'relative-root', 'escape'), 'dir');
  await assert.rejects(runtime.worktree(malicious, 'escape/child'), /canonical directory/);
  await assert.rejects(lstat(join(retryBase, 'child')), {code: 'ENOENT'});
  config.instances[0]!.chats = [];
  const automatic = {...session, id: randomUUID(), cwd: omp.workspace};
  const automaticAgain = {...session, id: automatic.id, cwd: omp.workspace};
  await runtime.worktree(automatic);
  // A second unbound invocation for another history cannot reuse a fixed branch.
  automaticAgain.id = randomUUID();
  await runtime.worktree(automaticAgain);
  assert.notEqual(automatic.cwd, automaticAgain.cwd);
});
