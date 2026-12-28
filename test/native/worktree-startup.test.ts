import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, rm, writeFile } from 'node:fs/promises';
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
// process creation or stalled extension startup must remain retryable because
// neither reached native worktree dispatch.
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
  const startupMode = join(omp.dataDir, 'startup-mode');
  await writeFile(startupMode, 'ready');
  await writeFile(extension, `import { readFile, writeFile } from 'node:fs/promises';
  import { setTimeout } from 'node:timers/promises';
  export default function (pi) {
    pi.on('session_start', async () => {
      if (await readFile(${JSON.stringify(startupMode)}, 'utf8') === 'stall') {
        await writeFile(${JSON.stringify(startupMode)}, 'entered');
        // The real subprocess must stay alive until the bridge's deadline kills it.
        await setTimeout(60000);
      }
    });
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
  const rpcConfig = join(directory, 'worktree.yml');
  await rm(rpcConfig, {force: true});
  try {
    await assert.rejects(runtime.worktree(session, 'prepared-worktree', async () => {
      // Change the executable only at the final RPC boundary, after registry
      // discovery; otherwise ENOENT there would not cover worktree process spawn.
      try { await readFile(rpcConfig); }
      catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
        throw error;
      }
      config.omp.executable = join(omp.dataDir, 'missing-omp');
    }), error =>
      error instanceof Error && !(error instanceof WorktreePreparationError) &&
      'code' in error && error.code === 'ENOENT');
  } finally { config.omp.executable = omp.executable; }
  await rm(rpcConfig, {force: true});
  const startupTimeoutMs = config.omp.startupTimeoutMs;
  try {
    await assert.rejects(runtime.worktree(session, 'prepared-worktree', async () => {
      // Stall the real RPC extension after preset discovery, which uses OMP too.
      try { await readFile(rpcConfig); }
      catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
        throw error;
      }
      await writeFile(startupMode, 'stall');
      config.omp.startupTimeoutMs = 4000;
    }), error =>
      error instanceof Error && !(error instanceof WorktreePreparationError) &&
      error.message.includes('OMP worktree command timed out'));
    assert.equal(await readFile(startupMode, 'utf8'), 'entered');
  } finally {
    config.omp.startupTimeoutMs = startupTimeoutMs;
    await writeFile(startupMode, 'ready');
  }
  await runtime.worktree(session, 'prepared-worktree');
  await omp.assertWorktree(session, 'prepared-worktree');
  assert.deepEqual(await runtime.existingBinding(session), original);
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
});
