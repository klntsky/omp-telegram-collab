import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/store.js';
import type { WorktreeTarget } from '../src/omp.js';
import { decodeWorktreeCleanupCallback, encodeWorktreeCleanupCallback } from '../src/bot/worktree-cleanup-callback.js';

// Permanent: an upgrade must not turn an ordinary-removal approval into permission
// to discard dirty data, even if its token is repackaged as a force callback.
test('legacy cleanup approvals cannot authorize force and fresh approvals can be revoked and replaced', () => {
  const store = new Store(':memory:');
  try {
    const session = store.createSession({ botId: 1, chatId: -100, threadId: 17, instanceId: 1, cwd: '/work/topic' }, 'Cleanup');
    const target: WorktreeTarget = {
      path: session.cwd, dev: 1, ino: 2, gitDir: '/work/.git/worktrees/topic', commonDir: '/work/.git', sessionId: 'native-session',
    };
    const legacyToken = store.worktreeConfirmations.issue(session, 10, 42, target);
    const legacyIdentity = JSON.stringify([session.botId, session.chatId, session.threadId, target.path,
      target.dev, target.ino, target.gitDir, target.commonDir, target.sessionId]);
    store.db.prepare('UPDATE worktree_confirmations SET identity=? WHERE session_id=?').run(legacyIdentity, session.id);
    assert.equal(decodeWorktreeCleanupCallback(`wtcleanup:c:${session.id}:${legacyToken}`), undefined);
    const crafted = decodeWorktreeCleanupCallback(`wtcleanup:f:${session.id}:${legacyToken}`);
    assert.ok(crafted && crafted.action === 'force');
    const legacy = store.worktreeConfirmations.get(crafted.sessionId, 10, crafted.token);
    assert.ok(legacy);
    assert.equal(store.worktreeConfirmations.matches(legacy, session, target), false);

    const freshToken = store.worktreeConfirmations.issue(session, 10, 42, target);
    assert.notEqual(freshToken, legacyToken);
    assert.equal(store.worktreeConfirmations.get(session.id, 10, legacyToken), undefined);
    const fresh = store.worktreeConfirmations.get(session.id, 10, freshToken);
    assert.ok(fresh);
    assert.equal(fresh.adminId, 42);
    assert.equal(store.worktreeConfirmations.matches(fresh, session, target), true);
    assert.deepEqual(decodeWorktreeCleanupCallback(encodeWorktreeCleanupCallback({ action: 'force', sessionId: session.id, token: freshToken })),
      { action: 'force', sessionId: session.id, token: freshToken });
    store.worktreeConfirmations.invalidate(session.id, freshToken);
    assert.equal(store.worktreeConfirmations.get(session.id, 10, freshToken), undefined);
    const replacementToken = store.worktreeConfirmations.issue(session, 10, 42, target);
    assert.notEqual(replacementToken, freshToken);
    const replacement = store.worktreeConfirmations.get(session.id, 10, replacementToken);
    assert.ok(replacement);
    assert.equal(store.worktreeConfirmations.matches(replacement, session, target), true);
  } finally {
    store.close();
  }
});
