import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SqliteGateStore } from '../dist/index.js';

test('a repeat check leaves the authority revision unchanged and never succeeds with a stale revision', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'daleel-authority-revision-'));
  const path = join(folder, 'authority.sqlite');
  const first = new SqliteGateStore(path);
  const second = new SqliteGateStore(path);
  t.after(async () => {
    second.close();
    first.close();
    await rm(folder, { recursive: true, force: true });
  });

  const checkpoint = { height: '8', hash: 'a'.repeat(64), timeMs: Date.now() };
  const state = { checkpoint, owner: 'original-owner', active: true, grant: 'enrollment',
    custodyEpoch: 'epoch-1', bindingRevision: 'binding-1', referenceKeyHex: 'b'.repeat(64), verifiedKeyHex: 'b'.repeat(64) };
  assert.equal(first.saveAuthority('policy', undefined, state), true);
  assert.deepEqual(first.getAuthority('policy'), { revision: 0, state });
  assert.equal(first.saveAuthority('policy', 0, { ...state }), true);
  assert.equal(second.saveAuthority('policy', 0, { ...state }), true);
  assert.equal(second.getAuthority('policy').revision, 0);

  const rebind = { ...state, verifiedKeyHex: null, bindingRevision: 'binding-2' };
  assert.equal(second.saveAuthority('policy', 0, rebind), true);
  assert.equal(first.saveAuthority('policy', 0, state), false);
  assert.deepEqual(first.getAuthority('policy'), { revision: 1, state: rebind });
});
