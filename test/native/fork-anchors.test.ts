import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { TopicSession } from '../../shared/contracts.js';
import { emptyConfig, writeConfig } from '../../src/config.js';
import { OmpRuntime } from '../../src/runtime.js';
import type { ForkTarget } from '../../src/omp.js';
import { setupOmpEnvironment } from '../e2e/helpers/omp-environment.js';
import { readSessionHistory } from '../e2e/helpers/model-tasks.js';
import { bounded } from '../e2e/helpers/async.js';

// Permanent: Historical anchors are not authority to fork another conversation,
// another entry kind or an inactive branch. Real native tree/fork commands must
// select prompt and answer ancestry from disk, independently of wire parents.
// Live Telegram forks cover successful selection, not these invalid-history
// and revoked-authorization boundaries.
test('native fork anchors select current ancestry and reject foreign or inactive entries', { timeout: 180000 }, async t => {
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
  const config = emptyConfig(join(omp.dataDir, 'config.yaml'));
  config.dataDir = omp.dataDir;
  config.instances = [{ id: 1, defaultDir: omp.workspace, chats: [] }];
  config.omp = { executable: omp.executable, args: [...omp.args, '--no-skills'], maxSessions: 3, startupTimeoutMs: 60000 };
  writeConfig(config);
  const runtime = new OmpRuntime(config);
  cleanup.push(() => runtime.close());
  const source: TopicSession = {
    id: randomUUID(), instanceId: 1, botId: 1, chatId: 1, threadId: 1, cwd: omp.workspace,
    name: 'Fork source', runtime: { kind: 'managed' }, status: 'open', createdAt: Date.now(),
  };
  cleanup.push(() => runtime.kill(source));
  const binding = await runtime.ensure(source);
  await runtime.kill(source);
  const pin = JSON.parse(await readFile(join(omp.dataDir, 'sessions', source.id, 'binding.json'), 'utf8')) as { sessionFile: string };
  const timestamp = new Date().toISOString();
  const prompt = (id: string, parentId: string | null) => ({
    type: 'custom_message', id, parentId, timestamp, customType: 'collab-prompt', content: id, display: true,
  });
  const answer = (id: string, parentId: string) => ({
    type: 'message', id, parentId, timestamp, message: {
      role: 'assistant', content: [{ type: 'text', text: id }], api: 'openai-completions', provider: 'openai', model: 'fixture',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop', timestamp: Date.now(),
    },
  });
  await appendFile(pin.sessionFile, [
    prompt('root-prompt', null), prompt('old-prompt', 'root-prompt'), answer('old-answer', 'old-prompt'),
    prompt('current-prompt', 'root-prompt'), answer('current-answer', 'current-prompt'),
  ].map(entry => JSON.stringify(entry)).join('\n') + '\n');
  const original = await readSessionHistory(omp.dataDir, source.id);
  const target = (entryId: string, kind: ForkTarget['kind']): ForkTarget => ({ ompSessionId: binding.sessionId, entryId, kind });
  for (const selected of [target('current-prompt', 'collab-prompt'), target('current-answer', 'assistant')]) {
    const destination = { ...source, id: randomUUID(), threadId: selected.kind === 'assistant' ? 3 : 2 };
    const reservation = await runtime.reserveSession(destination.id);
    try {
      for (const invalid of [
        { ...selected, ompSessionId: randomUUID() },
        target('old-prompt', 'collab-prompt'), target('old-answer', 'assistant'),
        target('current-prompt', 'assistant'), target('current-answer', 'collab-prompt'),
      ]) await assert.rejects(runtime.fork(source, destination, invalid), /Fork anchor/);
      const denied = new Error('Fork mutation authorization revoked');
      await assert.rejects(runtime.fork(source, destination, selected, async () => { throw denied; }), error => error === denied);
      await runtime.fork(source, destination, selected);
      const fork = (await readSessionHistory(omp.dataDir, destination.id)).trim().split('\n').map(line => JSON.parse(line));
      assert.ok(fork.some(entry => entry.id === 'root-prompt'));
      assert.ok(fork.some(entry => entry.id === 'current-prompt' && entry.parentId === 'root-prompt'));
      assert.equal(fork.some(entry => entry.id === 'current-answer'), selected.kind === 'assistant');
      assert.equal(fork.some(entry => entry.id === 'old-prompt' || entry.id === 'old-answer'), false);
      const forkBinding = await runtime.existingBinding(destination);
      assert.ok(forkBinding);
      assert.notEqual(forkBinding.sessionId, binding.sessionId);
      assert.equal(await readSessionHistory(omp.dataDir, source.id), original);
      assert.deepEqual(await runtime.existingBinding(source), { sessionId: binding.sessionId });
    } finally { reservation.release(); }
  }
});
