import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { TelegramTestUser } from './helpers/telegram-user.js';

const child = process.env.OMP_TELEGRAM_LIFECYCLE_CHILD === '1';

// Permanent: real Telegram RPC deadlines must be released after their results so the
// shared user client's root teardown lets its process exit. Workflow assertions alone
// cannot detect a process held alive by completed RPCs' provisioning-length timers.
test('shared Telegram user releases completed RPC deadlines on process teardown', { timeout: 20000 }, async t => {
  if (child) {
    const user = await TelegramTestUser.connect({ timeoutMs: 10000 });
    t.after(() => user.close());
    assert.ok(Number.isSafeInteger(user.account.id));
    assert.equal(user.account.isBot, false);
    return;
  }
  // A nested Node test runner must not inherit its parent's internal worker mode.
  const env: NodeJS.ProcessEnv = { ...process.env, OMP_TELEGRAM_LIFECYCLE_CHILD: '1' };
  delete env.NODE_TEST_CONTEXT;
  await promisify(execFile)(process.execPath, ['--import', 'tsx', '--test', import.meta.filename], {
    env,
    timeout: 15000,
    encoding: 'utf8',
  });
});
