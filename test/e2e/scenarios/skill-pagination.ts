import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import test from 'node:test';
import { isMentionableSkillName } from '../../../src/skill-commands.js';
import { telegramTestTimeouts } from '../../../scripts/lib/telegram-test-deadline.js';
import { setupCollaborationTest } from '../helpers/collaboration-fixture.js';
import { clickPanel, createManagedTopic, enrollForum, openPanel, waitForPanel } from '../helpers/telegram-actions.js';

export function registerSkillPagination(): void {
  // Permanent: Real Telegram pagination must preserve absolute OMP catalog identities and
  // user/topic pending selections across navigation; existing single-page skill flows miss index rebasing.
  test('skill pages retain first, middle, and final selections from project-local discovery', { timeout: telegramTestTimeouts.provision + 240000 }, async t => {
    const app = await setupCollaborationTest(t, { scenarios: [] });
    const directory = await mkdtemp(join(app.omp.workspace, 'skill-pagination-'));
    const names = Array.from({ length: 45 }, (_, index) => `pagination-${String(index).padStart(2, '0')}`);
    await Promise.all(names.map(async name => {
      const path = join(directory, '.omp', 'skills', name);
      await mkdir(path, { recursive: true });
      await writeFile(join(path, 'SKILL.md'), `---\nname: ${name}\ndescription: Pagination identity ${name}\n---\nUse this skill only when explicitly selected.\n`);
    }));
    app.setFolderOptions([relative(app.omp.workspace, directory)]);
    await enrollForum(app);
    const session = await createManagedTopic(app);
    assert.equal(session.cwd, await realpath(directory));
    const catalog = (await app.runtime.listSkills(session.instanceId, session)).filter(skill => isMentionableSkillName(skill.name));
    for (const name of names) assert.ok(catalog.some(skill => skill.name === name), `OMP discovers ${name}`);
    const key = {
      botId: app.telegram.bot.id,
      destination: { kind: 'topic' as const, chatId: session.chatId, threadId: session.threadId },
      userId: app.telegram.user.account.id,
    };
    const generalKey = { ...key, destination: { kind: 'general' as const, chatId: session.chatId } };
    const selected: string[] = [];
    const pending = () => {
      assert.deepEqual(app.store.getPendingSkills(key), selected);
      assert.deepEqual(app.store.getPendingSkills(generalKey), []);
    };
    let panel = await openPanel(app, '/skills', session.threadId);
    const token = panel.buttons.find(data => data.startsWith('skills:add:'))!.split(':')[2]!;
    const assertPage = (offset: number) => {
      assert.deepEqual(panel.buttons.filter(data => data.startsWith('skills:add:')).map(data => Number(data.split(':')[3])), catalog.slice(offset, offset + 20).map((_, index) => offset + index));
      pending();
    };
    const navigate = async (offset: number) => {
      const callback = `skills:page:${token}:${offset}`;
      const index = panel.buttons.indexOf(callback);
      assert.ok(index >= 0, `Delivered keyboard offers offset ${offset}`);
      const start = app.apiCalls.length;
      await clickPanel(app, panel, index);
      panel = await waitForPanel(app, '/skills', 'skills:add:', start, session.threadId);
      assertPage(offset);
    };
    const select = async (index: number) => {
      const button = panel.buttons.indexOf(`skills:add:${token}:${index}`);
      assert.ok(button >= 0, `Delivered keyboard offers catalog index ${index}`);
      await clickPanel(app, panel, button);
      selected.push(catalog[index]!.name);
      await app.waitForCondition(() => app.store.getPendingSkills(key).includes(catalog[index]!.name));
      pending();
    };
    assertPage(0);
    await select(0);
    await navigate(20);
    await select(20);
    const finalOffset = Math.floor((catalog.length - 1) / 20) * 20;
    assert.ok(finalOffset >= 40 && catalog.length % 20 !== 0, 'Fixture reaches a partial page beyond the original cutoff');
    for (let offset = 40; offset <= finalOffset; offset += 20) await navigate(offset);
    await select(catalog.length - 1);
    for (let offset = finalOffset - 20; offset >= 0; offset -= 20) await navigate(offset);
    pending();
    await app.sendAndWait('/skills clear', session.threadId);
    selected.length = 0;
    pending();
  });
}
