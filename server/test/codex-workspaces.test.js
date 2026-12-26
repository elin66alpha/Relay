'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCodexWorkspaces } = require('../lib/codex-workspaces');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-spaces-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'spaces.json');
  const login = {
    sessionId: 'private-login', isActive: true, userId: 'private-user', email: 'private@example.invalid',
    selectedWorkspaceAccountId: 'private-main',
    workspaces: [
      { accountId: 'private-main', name: 'private-name', kind: 'personal' },
      { accountId: 'private-org', name: 'private-employer', kind: 'workspace' },
      { accountId: 'private-other', kind: 'personal' },
      { accountId: 'private-locked', canAccessWithSession: false },
      { accountId: 'private-deactivated', isDeactivated: true },
    ],
  };
  const sessions = () => ({ activeSessionId: login.sessionId,
    sessions: [{ sessionId: 'private-unrelated', isActive: false }, login] });
  const changes = [];
  const catalogs = [];
  const pool = {
    hasWork: () => false,
    async callDriver(method, params) {
      if (method === 'listSpaces') return sessions();
      if (method === 'listModels') return { data: [] };
      assert.equal(method, 'switchSpace');
      assert.equal(params.sessionId, login.sessionId);
      login.selectedWorkspaceAccountId = params.accountId;
      // A CLI without saved-account support returns only the selected row.
      return { activeSessionId: login.sessionId, sessions: [{
        ...login, workspaces: [{ accountId: params.accountId }],
      }] };
    },
  };
  const start = () => createCodexWorkspaces({
    pool, busy: () => false, file, onChange: (id) => changes.push(id),
    setCatalog: (result) => catalogs.push(result),
  });
  return { start, file, login, pool, changes, catalogs, service: start() };
}

test('same-login aliases are stable, private and reversible, including a second personal space', async (t) => {
  const { service, file, changes, start } = setup(t);
  const initial = await service.list();
  const [main, org, other, locked, disabled] = initial.spaces;
  assert.equal(main.id, initial.activeId);
  assert.equal(service.agentKey(), 'codex');
  assert.equal(other.kind, 'personal');
  assert.notEqual(main.id, other.id);
  assert.equal(org.kind, 'workspace');
  assert.equal(locked.disabled, true);
  for (const row of [locked, disabled]) {
    await assert.rejects(service.select(main.id, row.id), { code: 'CODEX_SPACE_LOGIN' });
  }
  await assert.rejects(service.select(main.id, 'private-unrelated'), { code: 'CODEX_SPACE_UNKNOWN' });
  const next = await service.select(main.id, org.id);
  assert.deepEqual(next.spaces, initial.spaces);
  assert.equal(next.activeId, org.id);
  assert.deepEqual(changes, [org.id]);
  assert.equal(service.agentKey(), 'codex:' + org.id);
  assert.doesNotMatch(JSON.stringify(next) + fs.readFileSync(file, 'utf8'), /private/);
  const restarted = start();
  assert.deepEqual(await restarted.list(), next);
  await assert.rejects(restarted.select(main.id, other.id), { code: 'CODEX_SPACE_CHANGED' });
  await restarted.select(org.id, other.id);
  assert.deepEqual(await restarted.select(other.id, main.id), initial);
  assert.equal(restarted.agentKey(), 'codex');
});

test('no concurrent switches, child work, or new turns during a switch', async (t) => {
  const { service, pool } = setup(t);
  const { spaces: [a, b] } = await service.list();
  pool.hasWork = () => true;
  await assert.rejects(service.select(a.id, b.id), { code: 'CODEX_BUSY' });
  pool.hasWork = () => false;
  const original = pool.callDriver;
  let unblock;
  const gate = new Promise((resolve) => { unblock = resolve; });
  pool.callDriver = async (...args) => { await gate; return original(...args); };
  const switching = service.select(a.id, b.id);
  await assert.rejects(service.select(a.id, b.id), { code: 'CODEX_BUSY' });
  await assert.rejects(service.verifyTurn('/project\0codex'), { code: 'CODEX_BUSY' });
  pool.hasWork = () => true;
  unblock();
  await assert.rejects(switching, { code: 'CODEX_BUSY' });
  assert.equal(service.isSwitching(), false);
  assert.equal(service.activeId(), a.id);
});

test('host-side changes fence old turns and swarm prompts, API-key mode stays usable', async (t) => {
  const { service, pool, login, changes } = setup(t);
  const { spaces: [, org] } = await service.list();
  await service.verifyTurn('/project\0codex');
  login.selectedWorkspaceAccountId = 'private-org';
  await assert.rejects(service.verifyTurn('/project\0codex'), { code: 'CODEX_SPACE_CHANGED' });
  assert.deepEqual(changes, [org.id]);
  await assert.rejects(service.verifyTurn('group', ''), { code: 'CODEX_SPACE_CHANGED' });
  await service.verifyTurn('group', org.id);
  await service.verifyTurn('/project\0codex:' + org.id);
  pool.callDriver = async () => ({ activeSessionId: null, sessions: [] });
  const unmanaged = await service.list();
  assert.deepEqual(unmanaged.spaces, []);
  assert.notEqual(unmanaged.activeId, org.id);
  await service.verifyTurn('/project\0' + service.agentKey());
  pool.callDriver = async () => { throw new Error('private-login failed'); };
  await assert.rejects(service.verifyTurn('/project\0' + service.agentKey()), {
    code: 'CODEX_SPACE_UNAVAILABLE', message: 'Codex workspace unavailable',
  });
});

test('speed catalog requests coalesce and results from a previous space are ignored', async (t) => {
  const { service, pool, catalogs } = setup(t);
  const { spaces: [a, b] } = await service.list();
  let resolve;
  const previous = pool.callDriver;
  pool.callDriver = async (...args) => args[0] === 'listModels'
    ? new Promise((done) => { resolve = done; }) : previous(...args);
  const loading = service.refreshCatalog();
  assert.equal(service.refreshCatalog(), loading);
  await service.select(a.id, b.id);
  resolve('old');
  await loading;
  assert.deepEqual(catalogs, [null]);
  pool.callDriver = previous;
  await service.refreshCatalog();
  await service.refreshCatalog();
  assert.deepEqual(catalogs, [null, { data: [] }]);
});
