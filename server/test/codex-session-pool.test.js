'use strict';

// The pool mechanics (cap, idle eviction, waiters, process lifecycle) live in
// stdio-agent-pool.js and are covered by acp-session-pool.test.js. This file
// covers what is specific to codex's app-server protocol.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createCodexSessionPool } = require('../lib/codex-session-pool');

const AGENT = path.join(__dirname, 'fixtures', 'fake-codex-agent.js');

// A failing assertion skips the test's own cleanup, and a live agent process
// keeps the runner from exiting — which hides the failure behind a hang.
const opened = [];
after(async () => {
  for (const cleanup of opened) await cleanup();
});

function makePool(options = {}) {
  const statePath = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'relay-codex-')),
    'state.log',
  );
  fs.writeFileSync(statePath, '');
  const childEnv = { FAKE_CODEX_STATE: statePath, ...(options.agentEnv || {}) };
  const pool = createCodexSessionPool({
    agentKey: 'fake-codex',
    env: {},
    command: () => ({ cmd: process.execPath, args: [AGENT] }),
    ...options,
  });
  const previous = {};
  for (const [key, value] of Object.entries(childEnv)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  const done = async () => {
    await pool.shutdown();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  opened.push(done);
  return {
    pool,
    state: () => fs.readFileSync(statePath, 'utf8').split('\n').filter(Boolean),
    done,
  };
}

function send(pool, key, prompt, extra = {}) {
  return pool.send({ key, prompt, cwd: '/w', onMessage: () => {}, ...extra });
}

function textOf(events) {
  return events
    .filter((e) => e.type === 'delta')
    .map((e) => e.text)
    .join('');
}

function recordBackground() {
  const turns = [];
  return {
    turns,
    onBackgroundTurn({ interrupt }) {
      const turn = { messages: [], interrupt, result: null, error: null };
      turns.push(turn);
      return {
        onMessage: (event) => turn.messages.push(event),
        finish: (result) => { turn.result = result; },
        fail: (err) => { turn.error = err; },
      };
    },
  };
}

async function waitFor(check, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

test('steering targets a live accepted turn, quotes only accepted input and never starts a new turn', async () => {
  const { pool, state, done } = makePool();
  const events = [];
  assert.equal(await pool.steer('a', 'offline'), false);
  assert.deepEqual(state(), []);
  const active = send(pool, 'a', 'hang', { onMessage: (event) => events.push(event) });
  assert.ok(await waitFor(() => state().some((line) => line.startsWith('accepted '))));
  await pool.readAccount(); // Drain stdout through the acceptance frame.
  assert.equal(await pool.steer('other', 'wrong session'), false);
  assert.equal(await pool.steer('a', 'reject'), false);
  assert.equal(await pool.steer('a', 'mismatch'), false);
  assert.deepEqual(events, []);
  const steering = pool.steer('a', 'redirect');
  assert.equal(await pool.steer('a', 'double tap'), false);
  assert.equal(await steering, true);
  const result = await active;
  assert.equal(result.result.stopReason, 'completed');
  assert.deepEqual(events, [
    { type: 'note', text: 'redirect' },
    { type: 'delta', text: 'redirected', itemId: 'answer' },
  ]);
  assert.equal(await pool.steer('a', 'late'), false);
  assert.equal(state().filter((line) => line.startsWith('turn ')).length, 1);
  assert.deepEqual(state().filter((line) => line.startsWith('steer ')),
    ['reject', 'mismatch', 'redirect'].map((text) =>
      `steer ${result.sessionId} ${result.result.turn.id} ${text}`));
  await done();
});

test('a turn is settled by turn/completed, not by the turn/start response', async () => {
  // This is the shape that separates codex from ACP: turn/start returns as soon
  // as the turn is accepted, so the reply arrives afterwards on the stream.
  const { pool, state, done } = makePool();
  const events = [];
  const first = await send(pool, 'a', 'one', { onMessage: (e) => events.push(e) });
  assert.equal(first.result.stopReason, 'completed');
  assert.equal(textOf(events), 'echo:one');
  // The command item reaches the runner so it can render a progress label.
  assert.deepEqual(
    events.filter((e) => e.type === 'item').map((e) => e.item.type),
    ['commandExecution'],
  );
  // The context size is the latest request's, not the thread's running total.
  assert.deepEqual(
    events.filter((e) => e.type === 'context'),
    [{ type: 'context', used: 4200, size: 258400 }],
  );

  const second = await send(pool, 'a', 'two');
  assert.equal(second.sessionId, first.sessionId, 'same thread');
  assert.equal(state().filter((l) => l.startsWith('start ')).length, 1);
  await done();
});

test('model/list reads every page and respects host and workspace speed limits', async () => {
  const { parseCodexCatalog } = require('../lib/model-discovery');
  for (const policy of ['independent', 'shared', 'blocked']) {
    const { pool, done } = makePool({ agentEnv: { FAKE_CODEX_SPEED_POLICY: policy } });
    const models = parseCodexCatalog(await pool.callDriver('listModels'));
    assert.deepStrictEqual(models.map((model) => model.id), ['first', 'next']);
    const tiers = policy === 'independent' ? ['ultrafast'] : [];
    assert.deepStrictEqual(models.map((model) => model.serviceTiers), [tiers, tiers]);
    await done();
  }
});

test('account checks share the persistent app-server and can force refresh', async () => {
  const { pool, state, done } = makePool();
  const account = await pool.readAccount({ refreshToken: true });
  assert.equal(account.account.type, 'chatgpt');
  assert.equal(account.account.email, 'must-not-leave-the-backend@example.invalid');
  assert.ok(state().includes('account refresh=true'));

  await send(pool, 'a', 'after-account-check');
  assert.equal(state().filter((line) => line.startsWith('spawn ')).length, 1);
  await done();
});

test('a cold start resumes the stored thread id', async () => {
  const { pool, state, done } = makePool();
  const result = await send(pool, 'a', 'one', { resumeId: 'stored-thread' });
  assert.ok(state().some((l) => l.startsWith('resume stored-thread /w')));
  assert.equal(result.sessionId, 'stored-thread');
  assert.equal(result.startedNew, false);
  await done();
});

test('an unresumable thread falls back to a new one and says so', async () => {
  const { pool, state, done } = makePool({
    agentEnv: { FAKE_CODEX_NO_RESUME: '1' },
  });
  const result = await send(pool, 'a', 'one', { resumeId: 'gone' });
  assert.notEqual(result.sessionId, 'gone');
  assert.equal(result.startedNew, true);
  assert.ok(state().some((l) => l.startsWith('start ')));
  await done();
});

test('model and effort ride along on every turn, with no reopen', async () => {
  const { pool, state, done } = makePool();
  await send(pool, 'a', 'one', { model: 'gpt-x', effort: 'high' });
  await send(pool, 'a', 'two', { model: 'gpt-y', effort: 'low' });
  const turns = state().filter((l) => l.startsWith('turn '));
  assert.ok(turns[0].endsWith('model=gpt-x effort=high'));
  assert.ok(turns[1].endsWith('model=gpt-y effort=low'));
  // Changing them costs nothing: one thread, one process.
  assert.equal(state().filter((l) => l.startsWith('start ')).length, 1);
  assert.equal(state().filter((l) => l.startsWith('spawn ')).length, 1);
  await done();
});

test('a sandbox change reopens the thread but resumes the same conversation', async () => {
  // The sandbox is fixed when a thread opens, so it is the one setting the
  // runner passes as fixedKey.
  const { pool, state, done } = makePool();
  const first = await send(pool, 'a', 'one', {
    sandbox: 'read-only',
    fixedKey: 'read-only',
  });
  const second = await send(pool, 'a', 'two', {
    sandbox: 'workspace-write',
    fixedKey: 'workspace-write',
  });
  assert.equal(second.sessionId, first.sessionId, 'same conversation');
  assert.ok(state().includes(`unsubscribe ${first.sessionId}`));
  assert.ok(
    state().some((l) =>
      l.startsWith(`resume ${first.sessionId} /w sandbox=workspace-write`),
    ),
    'reopened with the new sandbox',
  );
  assert.equal(state().filter((l) => l.startsWith('spawn ')).length, 1);
  await done();
});

test('cancelling interrupts the accepted turn and leaves the thread usable', async () => {
  const { pool, state, done } = makePool();
  const controller = new AbortController();
  const pending = send(pool, 'a', 'hang', { signal: controller.signal });
  // The turn id only exists once the turn is accepted, and it is the only
  // thing that can be interrupted.
  await waitFor(() => state().some((l) => l.startsWith('accepted ')));
  controller.abort();
  await assert.rejects(pending, (err) => err.code === 'AGENT_CANCELLED');
  assert.ok(state().some((l) => l.startsWith('interrupt ')));

  const next = await send(pool, 'a', 'after');
  assert.equal(next.result.stopReason, 'completed');
  assert.equal(state().filter((l) => l.startsWith('start ')).length, 1);
  await done();
});

test('cancelling before the turn is accepted still interrupts it', async () => {
  // turn/start returns asynchronously, so a fast cancel lands while there is
  // nothing to interrupt yet. Doing nothing would leave codex running the turn
  // until the pool gave up and dropped the whole session.
  const { pool, state, done } = makePool({ cancelGraceMs: 30_000 });
  const controller = new AbortController();
  const pending = send(pool, 'a', 'hang-slow', { signal: controller.signal });
  await waitFor(() => state().some((l) => l.includes(' hang-slow')));
  assert.ok(
    !state().some((l) => l.startsWith('accepted ')),
    'cancelled before acceptance',
  );
  controller.abort();
  await assert.rejects(pending, (err) => err.code === 'AGENT_CANCELLED');
  assert.ok(
    await waitFor(() => state().some((l) => l.startsWith('interrupt '))),
    'interrupted as soon as the turn id arrived',
  );
  await done();
});

test('a retryable error is not treated as a failed turn', async () => {
  const { pool, done } = makePool();
  const events = [];
  const result = await send(pool, 'a', 'retry', {
    onMessage: (e) => events.push(e),
  });
  assert.equal(result.result.stopReason, 'completed');
  assert.equal(textOf(events), 'recovered');
  await done();
});

test('a non-retryable error fails the turn', async () => {
  const { pool, done } = makePool();
  await assert.rejects(send(pool, 'a', 'boom'), /codex blew up/);
  await done();
});

test('approval requests are answered with codex vocabulary', async () => {
  const { pool, state, done } = makePool();
  const approved = [];
  await send(pool, 'a', 'perm', {
    onMessage: (e) => approved.push(e),
    onPermission: () => true,
  });
  assert.ok(state().includes('approval accept'), 'not the ACP or legacy token');
  assert.equal(textOf(approved), 'approval:accept');

  // Refusing uses the decline token, and no policy at all still answers.
  await send(pool, 'b', 'perm', { onPermission: () => false });
  assert.ok(state().includes('approval decline'));
  await send(pool, 'c', 'perm');
  assert.equal(state().filter((l) => l === 'approval decline').length, 2);
  await done();
});

test('purge deletes the thread in-protocol, with no CLI to shell out to', async () => {
  const { pool, state, done } = makePool();
  const first = await send(pool, 'a', 'one');
  const purged = await pool.forget('a', { purge: true, sessionId: first.sessionId });
  assert.equal(purged, true);
  assert.ok(state().includes(`delete ${first.sessionId}`));
  assert.equal(pool.stats().live, 0);
  await done();
});

test('purge works with no live process, opening one just to delete', async () => {
  const { pool, state, done } = makePool();
  assert.equal(pool.stats().connected, false);
  const purged = await pool.forget('gone', { purge: true, sessionId: 'th-old' });
  assert.equal(purged, true);
  assert.ok(state().includes('delete th-old'));
  // And it does not leave the process behind afterwards.
  assert.equal(pool.stats().connected, false);
  await done();
});

test('an idle background turn reaches its own thread without leaking into another', async () => {
  const { pool, done } = makePool();
  const background = recordBackground();
  const initial = [];
  await send(pool, 'a', 'background', {
    onMessage: (event) => initial.push(event),
    onBackgroundTurn: background.onBackgroundTurn,
  });
  assert.ok(await waitFor(() => background.turns.length === 1));
  const other = [];
  await send(pool, 'b', 'other', { onMessage: (event) => other.push(event) });
  assert.ok(await waitFor(() => background.turns[0].result));

  const turn = background.turns[0];
  assert.equal(textOf(initial), 'echo:background');
  assert.equal(textOf(other), 'echo:other');
  assert.equal(textOf(turn.messages), 'background reply');
  assert.deepEqual(turn.messages.filter((event) => event.type === 'context'), [
    { type: 'context', used: 4500, size: 258400 },
  ]);
  assert.equal(turn.messages.find((event) => event.type === 'item').item.type, 'commandExecution');
  assert.equal(turn.result.stopReason, 'completed');
  await done();
});

test('a background agentMessage completed item reaches the listener with its full text', async () => {
  const { pool, done } = makePool();
  const background = recordBackground();
  await send(pool, 'a', 'background-full', { onBackgroundTurn: background.onBackgroundTurn });
  assert.ok(await waitFor(() => background.turns[0] && background.turns[0].result));
  const messages = background.turns[0].messages;
  assert.equal(textOf(messages), '');
  assert.deepEqual(messages.find((event) => event.type === 'item' && event.item.type === 'agentMessage'), {
    type: 'item',
    item: { id: 'background-message', type: 'agentMessage', text: 'background full reply' },
  });
  await done();
});

test('a background turn can be interrupted and leaves the session usable', async () => {
  const { pool, state, done } = makePool();
  const background = recordBackground();
  const first = await send(pool, 'a', 'background-hang', {
    onBackgroundTurn: background.onBackgroundTurn,
  });
  assert.ok(await waitFor(() => background.turns.length === 1));
  const turn = background.turns[0];
  turn.interrupt();
  assert.ok(await waitFor(() => turn.result || turn.error));
  assert.ok(state().some((line) => line.startsWith(`interrupt ${first.sessionId} background-`)));
  assert.equal(turn.error && turn.error.code, 'AGENT_CANCELLED');
  const events = [];
  const next = await send(pool, 'a', 'after-stop', { onMessage: (event) => events.push(event) });
  assert.equal(next.sessionId, first.sessionId);
  assert.equal(textOf(events), 'echo:after-stop');
  await done();
});

test('a user turn waits for background completion and ignores its late events', async () => {
  const { pool, state, done } = makePool();
  const background = recordBackground();
  await send(pool, 'a', 'background', { onBackgroundTurn: background.onBackgroundTurn });
  assert.ok(await waitFor(() => background.turns.length === 1));
  const events = [];
  const next = send(pool, 'a', 'after-background', { onMessage: (event) => events.push(event) });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(!state().some((line) => line.includes(' after-background ')));
  const result = await next;
  assert.equal(result.result.stopReason, 'completed');
  assert.equal(textOf(events), 'echo:after-background');
  assert.equal(textOf(background.turns[0].messages), 'background reply');
  const lines = state();
  assert.ok(lines.findIndex((line) => line.startsWith('background-completed ')) <
    lines.findIndex((line) => line.includes(' after-background ')));
  await done();
});

test('background turns without a listener are consumed before the next user turn', async () => {
  const { pool, state, done } = makePool();
  await send(pool, 'a', 'background');
  assert.ok(await waitFor(() => state().some((line) => line.startsWith('background-start '))));
  // The response follows the background frames on stdout, so they are consumed.
  await pool.readAccount();
  const events = [];
  const result = await send(pool, 'a', 'after-background', { onMessage: (event) => events.push(event) });
  assert.equal(result.result.stopReason, 'completed');
  assert.equal(textOf(events), 'echo:after-background');
  await done();
});

test('running subagents keep an idle thread alive until completion from its old turn', async () => {
  const { pool, state, done } = makePool({ idleMs: 30 });
  const result = await send(pool, 'a', 'background-task');
  const completed = `child-completed ${result.sessionId} `;
  const unsubscribed = `unsubscribe ${result.sessionId}`;
  assert.ok(await waitFor(() => state().some((line) => line.startsWith(completed) || line === unsubscribed)));
  assert.ok(state().some((line) => line.startsWith(completed)), 'the child finished before idle eviction');
  assert.ok(await waitFor(() => state().includes(unsubscribed)), 'completion releases idle protection');
  const lines = state();
  assert.ok(lines.findIndex((line) => line.startsWith(completed)) < lines.indexOf(unsubscribed));
  await done();
});

test('a background turn before user acceptance stays separate from the pending user turn', async () => {
  const { pool, state, done } = makePool();
  const background = recordBackground();
  const events = [];
  const result = await send(pool, 'a', 'background-before-accept', {
    onBackgroundTurn: background.onBackgroundTurn,
    onMessage: (event) => events.push(event),
  });
  assert.equal(result.result.stopReason, 'completed');
  assert.equal(textOf(events), 'echo:background-before-accept');
  assert.equal(background.turns.length, 1);
  assert.ok(await waitFor(() => background.turns[0].result));
  assert.equal(textOf(background.turns[0].messages), 'background reply');
  const lines = state();
  assert.ok(lines.findIndex((line) => line.startsWith('background-completed ')) <
    lines.findIndex((line) => line.startsWith('accepted ')));
  await done();
});

test('a user turn waiting behind tool-only background work can be cancelled immediately', { timeout: 2000 }, async () => {
  const { pool, state, done } = makePool();
  const background = recordBackground();
  await send(pool, 'a', 'background-tools-hang', { onBackgroundTurn: background.onBackgroundTurn });
  assert.ok(await waitFor(() => background.turns.length === 1));
  assert.equal(textOf(background.turns[0].messages), '');
  const controller = new AbortController();
  const waiting = send(pool, 'a', 'must-not-start', { signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, (err) => err.code === 'AGENT_CANCELLED');
  assert.ok(!state().some((line) => line.includes(' must-not-start ')));
  assert.ok(!state().some((line) => line.startsWith('interrupt ')));
  assert.equal(background.turns[0].result, null);
  assert.equal(background.turns[0].error, null);
  await done();
});

test('a rejected user start still delivers the independent background turn it received', async () => {
  const { pool, state, done } = makePool();
  const background = recordBackground();
  const events = [];
  await assert.rejects(send(pool, 'cold', 'background-before-reject', {
    onBackgroundTurn: background.onBackgroundTurn,
    onMessage: (event) => events.push(event),
  }), /foreground rejected/);
  assert.ok(await waitFor(() => background.turns[0] && background.turns[0].result));
  assert.equal(background.turns.length, 1);
  assert.equal(background.turns[0].result.stopReason, 'completed');
  assert.equal(textOf(background.turns[0].messages), 'background reply');
  assert.equal(textOf(events), '');
  const lines = state();
  assert.ok(lines.findIndex((line) => line.startsWith('background-completed ')) <
    lines.findIndex((line) => line.startsWith('rejected ')));
  await done();
});

test('Codex workspace and quota share the turn connection and release closed threads', async () => {
  const events = [];
  const { pool, done } = makePool({ onAccountEvent: (method) => events.push(method) });
  try {
    const { sessions: [login] } = await pool.callDriver('listSpaces', true);
    assert.equal(login.selectedWorkspaceAccountId, 'home');
    await send(pool, 'main', 'before');
    assert.equal(pool.stats().live, 1);
    assert.equal((await pool.callDriver('readRateLimits')).rateLimits.planType, 'plus');
    const switched = await pool.callDriver('switchSpace', { sessionId: login.sessionId, accountId: 'work' });
    assert.equal(switched.sessions[0].selectedWorkspaceAccountId, 'work');
    assert.equal((await pool.callDriver('readRateLimits')).rateLimits.planType, 'team');
    assert.equal(pool.stats().live, 0);
    assert.deepEqual(events, ['account/updated']);
  } finally {
    await done();
  }
});
