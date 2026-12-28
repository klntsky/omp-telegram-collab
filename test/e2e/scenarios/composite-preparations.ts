import assert from 'node:assert/strict';
import { it } from 'node:test';
import { channel } from 'node:diagnostics_channel';
import type { CollaborationTest } from '../helpers/collaboration-fixture.js';
import { completeWriteTask, readSessionHistory } from '../helpers/model-tasks.js';
import type { WorkflowTasks } from './workflow-tasks.js';

export function registerCompositePreparations(getApp: () => CollaborationTest, tasks: Pick<WorkflowTasks,
  'compositeSeed' | 'compositeSelected' | 'compositeRecovered' | 'compositeNew'>): void {
  // Permanent: Preparation-only commands must preserve stale skills and earlier successful
  // changes after a later failure, without queuing a task. A recovered automatic
  // worktree rejection must release its queue head while retaining native diagnostics
  // and the saved cwd/model, so a later real Telegram task can execute successfully.
  it('composite preparations preserve stale skills, survive later failures, and create without tasks', async t => {
    const app = getApp();

    const seed = await app.sendAndWait(`/new ${tasks.compositeSeed.prompt}`);
    const seedReply = await completeWriteTask(app, tasks.compositeSeed, seed);
    const session = app.store.getTopic({ botId: app.telegram.bot.id, destination: {
      kind: 'topic', chatId: app.telegram.forum.chatId, threadId: seedReply.replyToMessage!.threadId!,
    } })!;
    const skillKey = { botId: app.telegram.bot.id, destination: {
      kind: 'topic' as const, chatId: session.chatId, threadId: session.threadId,
    }, userId: app.telegram.user.account.id };
    app.store.addPendingSkill(skillKey, 'e2e-missing-pending');
    app.store.setNewTopicSkills(session.id, ['e2e-missing-topic']);
    t.after(() => {
      app.store.clearPendingSkills(skillKey);
      app.store.clearNewTopicSkills(session.id);
    });
    const assertSkillsIntact = () => {
      assert.deepEqual(app.store.getPendingSkills(skillKey), ['e2e-missing-pending']);
      assert.deepEqual(app.store.getNewTopicSkills(session.id), ['e2e-missing-topic']);
    };
    const prepare = async (command: string, threadId?: number) => {
      const frameStart = app.guestFrames.length;
      const apiStart = app.apiCalls.length;
      const requests = structuredClone([...app.omp.provider.requests]);
      const sent = await app.send(command, threadId);
      await app.waitForMessageHandled(sent.id);
      assert.deepEqual(app.guestFrames.slice(frameStart).filter(frame => frame.t === 'prompt'), []);
      assert.deepEqual([...app.omp.provider.requests], requests);
      app.omp.log('composite.preparation.deliveries', {
        messageId: sent.id, command, calls: app.apiCalls.slice(apiStart),
      });
      return sent;
    };
    const assertModel = async (sessionId: string, modelId: string) => {
      const history = (await readSessionHistory(app.omp.dataDir, sessionId)).trim().split('\n')
        .map(line => JSON.parse(line));
      const selected = history.findLast(entry => entry.type === 'model_change');
      assert.equal(selected?.model, `e2e/${modelId}`);
    };
    const run = async (task: WorkflowTasks['compositeSeed'], model: string, threadId: number) => {
      const sent = await app.sendAndWait(`/p ${task.prompt}`, threadId);
      await completeWriteTask(app, task, sent, threadId);
      assert.ok(app.omp.provider.requests.get(task.name)!.every(request => request.model === model));
    };

    await prepare('/p /modelpreset e2e-alternate', session.threadId);
    assertSkillsIntact();
    await prepare('/p /modelpreset openia', session.threadId);
    assertSkillsIntact();
    await assertModel(session.id, 'e2e-alternate');
    assert.equal(app.store.promptQueue.has(session.id), false);
    app.store.clearPendingSkills(skillKey);
    app.store.clearNewTopicSkills(session.id);
    await run(tasks.compositeSelected, 'e2e-alternate', session.threadId);

    // A reader lease allows preset control but blocks host replacement by /worktree.
    const release = app.runtime.retain(session.id);
    try {
      await prepare('/p /modelpreset e2e-primary /worktree', session.threadId);
    } finally {
      release();
    }
    await assertModel(session.id, 'e2e-model');
    assert.equal(app.store.getSession(session.id)!.cwd, session.cwd);
    assert.equal(app.store.promptQueue.has(session.id), false);
    const branch = `t.me/c/${String(session.chatId).replace(/^-100/, '')}/${session.threadId}`;
    await app.omp.git(session.cwd, 'branch', branch);
    // Restore a previously admitted automatic-preparation queue head, as startup
    // recovery does. Telegram traffic and native rejection remain entirely real.
    const receipt = await app.send('/status', session.threadId);
    await app.waitForMessageHandled(receipt.id);
    const rejectedId = app.store.promptQueue.enqueue(session.id, receipt.id,
      app.telegram.user.account.id, app.telegram.user.account.id,
      {text: 'Task whose automatic worktree preparation must be rejected'},
      {automaticWorktree: true});
    const failures: Array<{promptId: number; outcome: string; error: {message: string}}> = [];
    const logs = channel('omp-telegram.log');
    const observe = (record: unknown) => {
      const event = JSON.parse(String(record));
      if (event.event === 'prompt.worktree.failed' && event.promptId === rejectedId) failures.push(event);
    };
    logs.subscribe(observe);
    try {
      await run(tasks.compositeRecovered, 'e2e-model', session.threadId);
      assert.equal(app.store.getSession(session.id)!.cwd, session.cwd);
      assert.equal(await app.omp.git(session.cwd, 'rev-parse', `refs/heads/${branch}`),
        await app.omp.git(session.cwd, 'rev-parse', 'HEAD'));
      assert.deepEqual(failures.map(failure => ({outcome: failure.outcome, message: failure.error.message})), [{
        outcome: 'rejected',
        message: `Worktree creation failed: Branch '${branch}' already exists; pick another name.`,
      }]);
    } finally { logs.unsubscribe(observe); }
    await app.sendAndWait('/kill', session.threadId);

    const previousIds = new Set(app.store.listSessions(app.telegram.bot.id).map(value => value.id));
    await prepare('/new /worktree /modelpreset e2e-alternate');
    const created = app.store.listSessions(app.telegram.bot.id).filter(value => !previousIds.has(value.id));
    assert.equal(created.length, 1);
    const fresh = created[0]!;
    assert.notEqual(fresh.threadId, session.threadId);
    assert.deepEqual(fresh.runtime, { kind: 'managed' });
    assert.notEqual(fresh.cwd, app.omp.workspace);
    assert.equal(await app.omp.git(fresh.cwd, 'rev-parse', '--show-toplevel'), fresh.cwd);
    assert.equal(app.store.promptQueue.has(fresh.id), false);
    await assertModel(fresh.id, 'e2e-alternate');
    await run(tasks.compositeNew, 'e2e-alternate', fresh.threadId);
    app.omp.provider.assertComplete([
      tasks.compositeSeed.name, tasks.compositeSelected.name,
      tasks.compositeRecovered.name, tasks.compositeNew.name,
    ]);
  });
}
