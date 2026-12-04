import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { TopicSession } from '../../../shared/contracts.js';
import type { CollaborationTest } from './collaboration-fixture.js';
import { clickPanel, createManagedTopic, setTopicClosed, waitForPanel, type TelegramPanel } from './telegram-actions.js';

export async function createCleanupWorktree(app: CollaborationTest) {
  const created = await createManagedTopic(app);
  await app.runtime.worktree(created, `e2e-cleanup-${created.id}`);
  app.store.setSessionCwd(created.id, created.cwd);
  const session = app.store.getSession(created.id)!;
  const target = await app.runtime.inspectWorktree(session);
  assert.ok(target);
  return { session, target };
}

export async function closeForConfirmation(app: CollaborationTest, session: TopicSession) {
  const start = app.apiCalls.length;
  await setTopicClosed(app, session, true);
  const offer = await waitForPanel(app, 'worktree-cleanup', 'wtcleanup:o:', start, session.threadId);
  return requestCleanupConfirmation(app, session, offer);
}

export async function requestCleanupConfirmation(app: CollaborationTest, session: TopicSession, offer: TelegramPanel) {
  const target = await app.runtime.inspectWorktree(app.store.getSession(session.id)!);
  assert.ok(target);
  await writeFile(join(target.path, 'uncommitted-evidence'), 'retain uncommitted changes\n');
  const errorsBefore = (await applicationErrors(app)).length;
  const start = app.apiCalls.length;
  await clickPanel(app, offer, 0);
  const approval = await waitForPanel(app, 'worktree-cleanup', 'wtcleanup:f:', start, session.threadId);
  const refusal = z.object({
    message: z.string().regex(/contains modified or untracked files/),
    cause: z.object({ code: z.literal(128) }),
  });
  await app.waitForCondition(async () =>
    (await applicationErrors(app)).slice(errorsBefore).some(error => refusal.safeParse(error).success));
  assert.ok(app.apiCalls.slice(start).some(call => {
    const payload = z.object({ message_id: z.literal(approval.messageId), text: z.string() }).safeParse(call.payload);
    return payload.success && /contains modified or untracked files/.test(payload.data.text);
  }));
  assert.equal(await readFile(join(target.path, 'uncommitted-evidence'), 'utf8'), 'retain uncommitted changes\n');
  return approval;
}

export async function applicationErrors(app: CollaborationTest): Promise<unknown[]> {
  const failure = z.object({
    event: z.literal('application.log'),
    data: z.object({ level: z.literal('error'), error: z.unknown() }),
  });
  await app.omp.flushLogs();
  return (await readFile(join(app.omp.logDirectory, 'events.jsonl'), 'utf8')).split('\n').slice(0, -1).flatMap(line => {
    if (!line) return [];
    const parsed = failure.safeParse(JSON.parse(line));
    return parsed.success ? [parsed.data.data.error] : [];
  });
}
