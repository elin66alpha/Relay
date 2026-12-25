'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createClaudeSessionPool } = require('../lib/claude-session-pool');

// A stand-in for the Agent SDK: one fake process per query(), echoing each
// prompt pushed into the streaming input.
function fakeSdk() {
  const spawned = [];
  const deleted = [];
  let hangNext = false;
  let hangAll = false;
  // Messages to emit before the reply to the next prompt: what the CLI sends
  // for a turn it runs on its own. A function receives the pushed message.
  const before = [];
  // Messages to emit after the reply's result: a turn the CLI runs on its own
  // while the session is idle.
  const after = [];
  const sdk = { stamp: true };

  function query({ prompt, options }) {
    const session = {
      options,
      prompts: [],
      closed: false,
      interrupted: 0,
      // Settings changed on the running session, in order.
      changes: [],
      hang: hangNext || hangAll,
      sessionId: options.resume || `sess-${spawned.length + 1}`,
    };
    hangNext = false;
    spawned.push(session);
    const iterator = (async function* run() {
      for await (const message of prompt) {
        const text = String(message.message.content);
        session.prompts.push(text);
        yield { type: 'system', subtype: 'init', session_id: session.sessionId };
        for (const item of before.shift() || []) {
          yield {
            session_id: session.sessionId,
            ...(typeof item === 'function' ? item(message) : item),
          };
        }
        if (session.hang) {
          // A long turn that only finishes when interrupted, like the CLI
          // winding down on ESC.
          await new Promise((resolve) => {
            session.release = resolve;
          });
        }
        yield {
          type: 'assistant',
          session_id: session.sessionId,
          message: { id: 'm1', content: [{ type: 'text', text: `echo:${text}` }] },
        };
        if (session.dieAfterAssistant) throw new Error('cli exited');
        yield {
          type: 'result',
          subtype: 'success',
          session_id: session.sessionId,
          result: `echo:${text}`,
          // Like the CLI, name the message this result answers.
          ...(sdk.stamp ? { user_message_uuid: message.uuid } : {}),
        };
        for (const item of after.shift() || []) {
          yield { session_id: session.sessionId, ...item };
        }
      }
    })();
    return {
      [Symbol.asyncIterator]: () => iterator,
      close() {
        session.closed = true;
        iterator.return();
      },
      async getContextUsage() {
        return { totalTokens: 1200 * session.prompts.length, maxTokens: 200000 };
      },
      async setModel(model) {
        session.changes.push(model);
      },
      async applyFlagSettings(settings) {
        session.changes.push(settings);
      },
      async setPermissionMode(mode) {
        session.changes.push(mode);
        return { mode: sdk.forcedMode || mode };
      },
      async interrupt() {
        session.interrupted += 1;
        session.hang = false;
        if (session.release) session.release();
      },
    };
  }

  return Object.assign(sdk, {
    spawned,
    deleted,
    beforeNextReply(...items) {
      before.push(items);
    },
    afterNextReply(...items) {
      after.push(items);
    },
    hangNextTurn() {
      hangNext = true;
    },
    hangEveryTurn() {
      hangAll = true;
    },
    releaseAll() {
      hangAll = false;
      for (const session of spawned) {
        session.hang = false;
        if (session.release) session.release();
      }
    },
    query,
    async deleteSession(id, opts) {
      deleted.push({ id, dir: opts && opts.dir });
    },
  });
}

function makePool(sdk, options = {}) {
  return createClaudeSessionPool({ sdk, env: {}, ...options });
}

function send(pool, key, prompt, extra = {}) {
  return pool.send({
    key,
    prompt,
    cwd: '/w',
    sdkOptions: { model: 'm' },
    onMessage: () => {},
    ...extra,
  });
}

test('a second turn reuses the live session instead of spawning again', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  const first = await send(pool, 'a', 'one');
  const second = await send(pool, 'a', 'two');
  assert.equal(sdk.spawned.length, 1, 'one process for both turns');
  assert.deepEqual(sdk.spawned[0].prompts, ['one', 'two']);
  assert.equal(first.result.result, 'echo:one');
  assert.equal(second.result.result, 'echo:two');
  assert.equal(second.sessionId, 'sess-1');
  // Each finished turn reports what the conversation occupies after it.
  assert.deepEqual(second.context, { used: 2400, size: 200000 });
  await pool.shutdown();
});

test('changed settings apply to the live session', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  const plan = { model: 'm', effort: 'high', permissionMode: 'plan', settings: { fastMode: false } };
  await send(pool, 'a', 'one', { sdkOptions: plan });
  await send(pool, 'a', 'two', { sdkOptions: plan });
  assert.deepEqual(sdk.spawned[0].changes, [], 'nothing changed');
  await send(pool, 'a', 'three', {
    sdkOptions: { model: 'm2', permissionMode: 'auto', settings: { fastMode: true } },
  });
  assert.deepEqual(sdk.spawned[0].changes, [
    'm2', { enableWorkflows: null, fastMode: true, effortLevel: null }, 'auto',
  ]);
  assert.equal(sdk.spawned.length, 1, 'the process and its background tasks stay');
  await pool.shutdown();
});

test('a change the live session cannot take restarts it into the same conversation', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  const options = (permissionMode, extra) => ({ sdkOptions: { model: 'm', permissionMode, ...extra } });
  await send(pool, 'a', 'one', options('plan'));
  // Full bypass has to be acknowledged when the process starts.
  await send(pool, 'a', 'two', options('bypassPermissions', { allowDangerouslySkipPermissions: true }));
  assert.equal(sdk.spawned[0].closed, true, 'old process closed');
  assert.equal(
    sdk.spawned[1].options.resume,
    'sess-1',
    'restart resumes the conversation the user was in',
  );
  // Nor may a session run a wider tier than the one chosen.
  await send(pool, 'a', 'three', options('auto'));
  sdk.forcedMode = 'auto';
  await send(pool, 'a', 'four', options('plan'));
  assert.equal(sdk.spawned.length, 4);
  assert.equal(sdk.spawned[3].options.permissionMode, 'plan');
  await pool.shutdown();
});

test('a cold start resumes the stored session id', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  await send(pool, 'a', 'one', { resumeId: 'stored-id' });
  assert.equal(sdk.spawned[0].options.resume, 'stored-id');
  await pool.shutdown();
});

test('the live-process cap evicts the least recently used idle session', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk, { maxLive: 2 });
  await send(pool, 'a', 'one');
  await send(pool, 'b', 'one');
  assert.equal(pool.stats().live, 2);
  await send(pool, 'c', 'one');
  assert.equal(pool.stats().live, 2, 'never exceeds the cap');
  assert.equal(sdk.spawned[0].closed, true, 'oldest idle session evicted');
  assert.equal(sdk.spawned[1].closed, false);
  await pool.shutdown();
});

test('a turn blocked on the cap runs once another turn finishes', async () => {
  // Group chats summon several members at once, so more concurrent turns than
  // live slots is a normal state, not an error.
  const sdk = fakeSdk();
  const pool = makePool(sdk, { maxLive: 1 });
  sdk.hangNextTurn();
  const busy = send(pool, 'a', 'slow');
  await new Promise((resolve) => setTimeout(resolve, 10));

  let blockedDone = false;
  const blocked = send(pool, 'b', 'queued').then((value) => {
    blockedDone = true;
    return value;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(blockedDone, false, 'waits while the only slot is busy');
  assert.equal(pool.stats().waiting, 1);

  sdk.spawned[0].release();
  await busy;
  const result = await blocked;
  assert.equal(result.result.result, 'echo:queued');
  assert.equal(sdk.spawned[0].closed, true, 'the finished session made room');
  assert.equal(pool.stats().live, 1);
  await pool.shutdown();
});

test('an idle session is closed after the idle timeout', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk, { idleMs: 40 });
  await send(pool, 'a', 'one');
  assert.equal(pool.stats().live, 1);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(pool.stats().live, 1, 'still live before the timeout');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(pool.stats().live, 0, 'evicted once idle');
  assert.equal(sdk.spawned[0].closed, true);

  // The conversation is unaffected: the next turn cold-starts and resumes.
  await send(pool, 'a', 'two', { resumeId: 'sess-1' });
  assert.equal(sdk.spawned.length, 2);
  assert.equal(sdk.spawned[1].options.resume, 'sess-1');
  await pool.shutdown();
});

test('cancelling a turn interrupts it and rejects, leaving the session usable', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk, { interruptGraceMs: 10_000 });
  const controller = new AbortController();
  sdk.hangNextTurn();
  const pending = send(pool, 'a', 'slow', { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  await assert.rejects(pending, (err) => err.code === 'AGENT_CANCELLED');
  assert.equal(sdk.spawned[0].interrupted, 1, 'interrupt, not kill');
  assert.equal(sdk.spawned[0].closed, false, 'session survives the cancel');
  await pool.shutdown();
});

test('an already-aborted signal rejects without sending a prompt', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    send(pool, 'a', 'never', { signal: controller.signal }),
    (err) => err.code === 'AGENT_CANCELLED',
  );
  assert.deepEqual(sdk.spawned[0].prompts, []);
  await pool.shutdown();
});

test('forget with purge closes the session and deletes its transcript', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  await send(pool, 'a', 'one');
  const purged = await pool.forget('a', {
    purge: true,
    sessionId: 'sess-1',
    cwd: '/w',
  });
  assert.equal(purged, true);
  assert.equal(sdk.spawned[0].closed, true);
  assert.deepEqual(sdk.deleted, [{ id: 'sess-1', dir: '/w' }]);
  assert.equal(pool.stats().live, 0);
});

test('forget without purge drops the process but keeps the transcript', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  await send(pool, 'a', 'one');
  await pool.forget('a');
  assert.equal(sdk.spawned[0].closed, true);
  assert.deepEqual(sdk.deleted, []);
});

test('result messages settle the turn and are not replayed as progress', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  const seen = [];
  await send(pool, 'a', 'one', { onMessage: (m) => seen.push(m.type) });
  assert.deepEqual(seen, ['system', 'assistant']);
  await pool.shutdown();
});

test('message listener failures warn once per session and leave it usable', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  t.after(() => pool.shutdown());
  for (const prompt of ['one', 'two']) {
    let delivered = false;
    const { result } = await send(pool, 'a', prompt, {
      onMessage() {
        delivered = true;
        throw new Error('listener failed');
      },
    });
    assert.equal(delivered, true);
    assert.equal(result.result, `echo:${prompt}`);
  }
  assert.equal(sdk.spawned.length, 1, 'session survives listener failures');
  assert.equal(sdk.spawned[0].closed, false);
  assert.equal(warn.mock.calls.length, 1);
});

test('a dead warm session is retried cold rather than failing the turn', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  await send(pool, 'a', 'one');
  // Simulate the CLI exiting between turns: the reader loop ends and the pool
  // drops the entry, so the next turn has to cold-start.
  sdk.spawned[0].closed = true;
  await pool.forget('a');
  const second = await send(pool, 'a', 'two', { resumeId: 'sess-1' });
  assert.equal(sdk.spawned.length, 2);
  assert.equal(second.result.result, 'echo:two');
  await pool.shutdown();
});

test('concurrent cold starts never exceed the live-process cap', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk, { maxLive: 2 });
  sdk.hangEveryTurn();
  const a = send(pool, 'a', 'one');
  const b = send(pool, 'b', 'two');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(pool.stats().live, 2);
  assert.equal(sdk.spawned.length, 2, 'the third caller did not slip past the cap');

  const blocked = send(pool, 'c', 'three');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(sdk.spawned.length, 2);
  assert.equal(pool.stats().waiting, 1);

  sdk.releaseAll();
  await Promise.all([a, b, blocked]);
  assert.equal(sdk.spawned.length, 3, 'the blocked caller ran after a slot freed');
  assert.ok(pool.stats().live <= 2, 'still within the cap');
  await pool.shutdown();
});

test('a warm session that dies mid-reply is not silently re-run', async () => {
  // Retrying would replay text the user already saw.
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  await send(pool, 'a', 'one');
  sdk.spawned[0].dieAfterAssistant = true;
  await assert.rejects(
    send(pool, 'a', 'two'),
    (err) => err.code === 'CLAUDE_SESSION_LOST' && err.emitted === true,
  );
  assert.equal(sdk.spawned.length, 1, 'no hidden retry');
  await pool.shutdown();
});

test('shutdown closes every live session', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  await send(pool, 'a', 'one');
  await send(pool, 'b', 'one');
  await pool.shutdown();
  assert.equal(pool.stats().live, 0);
  assert.ok(sdk.spawned.every((s) => s.closed));
});

// What the CLI sends for a turn it runs itself on a background task's
// notification, e.g. the empty one after resuming a session whose task was cut
// off.
const ownTurnResult = {
  type: 'result',
  subtype: 'success',
  result: '',
  origin: { kind: 'task-notification' },
};

test('a result from a turn Claude ran on its own does not answer the pending turn', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  sdk.beforeNextReply(ownTurnResult);
  const { result } = await send(pool, 'a', 'one');
  assert.equal(result.result, 'echo:one');
  await pool.shutdown();
});

test('a message folded into a turn Claude started is answered by the result naming it', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  sdk.beforeNextReply((message) => ({
    ...ownTurnResult,
    result: 'folded',
    user_message_uuid: message.uuid,
  }));
  const { result } = await send(pool, 'a', 'one');
  assert.equal(result.result, 'folded');
  await pool.shutdown();
});

test('without a stamped message id, a turn Claude started is told apart by its origin', async () => {
  const sdk = fakeSdk();
  sdk.stamp = false;
  const pool = makePool(sdk);
  sdk.beforeNextReply(ownTurnResult);
  const { result } = await send(pool, 'a', 'one');
  assert.equal(result.result, 'echo:one');
  await pool.shutdown();
});

test('background work keeps a session past the idle timeout until it ends', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk, { idleMs: 40 });
  sdk.beforeNextReply({ type: 'system', subtype: 'task_started', task_id: 't1' });
  await send(pool, 'a', 'one');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(pool.stats().live, 1, 'a running background task is not idle');

  sdk.beforeNextReply({
    type: 'system',
    subtype: 'task_notification',
    task_id: 't1',
    status: 'completed',
  });
  await send(pool, 'a', 'two');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(pool.stats().live, 0, 'idle once the task ended');
  await pool.shutdown();
});

test('the live-process cap evicts a session without background work first', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk, { maxLive: 2 });
  sdk.beforeNextReply({ type: 'system', subtype: 'task_started', task_id: 't1' });
  await send(pool, 'a', 'one');
  await send(pool, 'b', 'one');
  await send(pool, 'c', 'one');
  assert.equal(sdk.spawned[0].closed, false, 'the session with background work stays');
  assert.equal(sdk.spawned[1].closed, true, 'the more recent idle one is evicted');
  await pool.shutdown();
});

function recordBackground() {
  const turns = [];
  let started;
  const firstStarted = new Promise((resolve) => {
    started = resolve;
  });
  const onBackgroundTurn = ({ notices, asked }) => {
    const turn = { notices, asked, messages: [], result: null, error: null };
    let settle;
    turn.settled = new Promise((resolve) => {
      settle = resolve;
    });
    turns.push(turn);
    started(turn);
    return {
      onMessage: (message) => turn.messages.push(message),
      finish: (result) => settle((turn.result = result)),
      fail: (err) => settle((turn.error = err)),
    };
  };
  return { turns, firstStarted, onBackgroundTurn };
}

function texts(messages) {
  return messages
    .filter((message) => message.type === 'assistant')
    .map((message) => message.message.content[0].text);
}

function bgText(text) {
  return {
    type: 'assistant',
    message: { id: 'bg', content: [{ type: 'text', text }] },
  };
}

const bgResult = { type: 'result', subtype: 'success', result: 'later' };

test('a turn Claude runs on its own while idle is handed to onBackgroundTurn', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  const bg = recordBackground();
  const notice = {
    type: 'system',
    subtype: 'task_notification',
    task_id: 't1',
    status: 'completed',
    summary: 'sleep finished',
  };
  sdk.afterNextReply(notice, bgText('later'), bgResult);
  await send(pool, 'a', 'one', { onBackgroundTurn: bg.onBackgroundTurn });
  await (await bg.firstStarted).settled;
  assert.equal(bg.turns.length, 1);
  assert.equal(bg.turns[0].asked, false);
  assert.deepEqual(
    bg.turns[0].notices.map((item) => item.summary),
    ['sleep finished'],
    'what woke Claude up comes with the turn',
  );
  assert.deepEqual(texts(bg.turns[0].messages), ['later']);
  assert.equal(bg.turns[0].result.result, 'later');
  await pool.shutdown();
});

test('background start failures warn once per session and leave it usable', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  t.after(() => pool.shutdown());
  let starts = 0;
  for (const prompt of ['one', 'two']) {
    sdk.afterNextReply(bgText('later'), bgText('continued'), bgResult);
    const { result } = await send(pool, 'a', prompt, {
      onBackgroundTurn() {
        starts += 1;
        throw new Error('background start failed');
      },
    });
    assert.equal(result.result, `echo:${prompt}`);
  }
  const { result } = await send(pool, 'a', 'three');
  assert.equal(result.result, 'echo:three');
  assert.equal(starts, 2);
  assert.equal(sdk.spawned.length, 1, 'session survives listener failures');
  assert.equal(sdk.spawned[0].closed, false);
  assert.equal(warn.mock.calls.length, 1);
});

test('background listener failures warn for each failure and leave the session usable', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  t.after(() => pool.shutdown());
  const failures = new Set();
  sdk.afterNextReply(bgText('later'), bgText('continued'), bgResult);
  await send(pool, 'a', 'one', {
    onBackgroundTurn: () => ({
      onMessage() {
        failures.add('message');
        throw new Error('background listener failed');
      },
      finish() {
        failures.add('finish');
        throw new Error('background finish failed');
      },
      fail() {},
    }),
  });
  const { result } = await send(pool, 'a', 'two');
  assert.equal(result.result, 'echo:two');
  assert.deepEqual([...failures], ['message', 'finish']);
  assert.equal(sdk.spawned.length, 1, 'session survives listener failures');
  assert.equal(sdk.spawned[0].closed, false);
  assert.equal(warn.mock.calls.length, 2);
});

test('a background turn keeps the stream until its result, even with a turn queued behind it', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  const bg = recordBackground();
  sdk.afterNextReply(bgText('later'));
  await send(pool, 'a', 'one', { onBackgroundTurn: bg.onBackgroundTurn });
  await bg.firstStarted;
  // The CLI finishes its own turn before it gets to the one pushed meanwhile.
  sdk.beforeNextReply(bgText('later, continued'), bgResult);
  const seen = [];
  const { result } = await send(pool, 'a', 'two', {
    onBackgroundTurn: bg.onBackgroundTurn,
    onMessage: (message) => {
      if (message.type === 'assistant') seen.push(message.message.content[0].text);
    },
  });
  assert.equal(result.result, 'echo:two');
  assert.deepEqual(seen, ['echo:two'], 'the queued turn gets only its own reply');
  await bg.turns[0].settled;
  assert.deepEqual(texts(bg.turns[0].messages), ['later', 'later, continued']);
  await pool.shutdown();
});

test('a background turn is not idle-closed, and fails when its session closes', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk, { idleMs: 40 });
  const bg = recordBackground();
  sdk.afterNextReply(bgText('later'));
  await send(pool, 'a', 'one', { onBackgroundTurn: bg.onBackgroundTurn });
  await bg.firstStarted;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(pool.stats().live, 1, 'a running background turn is not idle');
  await pool.shutdown();
  await bg.turns[0].settled;
  assert.equal(bg.turns[0].error.code, 'CLAUDE_SESSION_LOST');
});

test('without a listener a background turn is dropped, not leaked into the next turn', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  sdk.afterNextReply(bgText('later'));
  await send(pool, 'a', 'one');
  sdk.beforeNextReply(bgResult);
  const seen = [];
  await send(pool, 'a', 'two', {
    onMessage: (message) => {
      if (message.type === 'assistant') seen.push(message.message.content[0].text);
    },
  });
  assert.deepEqual(seen, ['echo:two']);
  await pool.shutdown();
});

test('a message folded into a background turn ends that turn as well as its own', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk);
  const bg = recordBackground();
  sdk.afterNextReply(bgText('later'));
  await send(pool, 'a', 'one', { onBackgroundTurn: bg.onBackgroundTurn });
  await bg.firstStarted;
  // The CLI injects the pushed message mid-turn: one result answers both.
  sdk.beforeNextReply(bgText('folded'), (message) => ({
    type: 'result',
    subtype: 'success',
    result: 'folded',
    user_message_uuid: message.uuid,
  }));
  const seen = [];
  const { result } = await send(pool, 'a', 'two', {
    onBackgroundTurn: bg.onBackgroundTurn,
    onMessage: (message) => {
      if (message.type === 'assistant') seen.push(message.message.content[0].text);
    },
  });
  assert.equal(result.result, 'folded');
  assert.deepEqual(seen, ['folded'], 'the reply after the push is the turn\'s');
  await bg.turns[0].settled;
  assert.deepEqual(texts(bg.turns[0].messages), ['later'], 'and is not repeated');
  await pool.shutdown();
});

test('a background turn can be interrupted', async () => {
  const sdk = fakeSdk();
  const pool = makePool(sdk, { interruptGraceMs: 20 });
  let interrupt;
  const bg = recordBackground();
  sdk.afterNextReply(bgText('later'));
  await send(pool, 'a', 'one', {
    onBackgroundTurn: (start) => {
      interrupt = start.interrupt;
      return bg.onBackgroundTurn(start);
    },
  });
  await bg.firstStarted;
  interrupt();
  // The grace timer is unref'd; keep the loop alive past it.
  await new Promise((resolve) => setTimeout(resolve, 60));
  await bg.turns[0].settled;
  assert.equal(sdk.spawned[0].interrupted, 1);
  assert.equal(bg.turns[0].error.code, 'CLAUDE_SESSION_LOST', 'a wedged CLI is dropped');
  await pool.shutdown();
});

test('toggling always-on keeps the same Claude process without restart and exempts it from idle close', async () => {
  const sdk = fakeSdk();
  const pinned = new Set();
  const pool = makePool(sdk, {
    idleMs: 40,
    isAlwaysOn: (key) => pinned.has(key),
  });
  await send(pool, 'a', 'one');
  assert.equal(sdk.spawned.length, 1);

  // Pin while live: stays alive past idle timeout and reuses the same process.
  pinned.add('a');
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(pool.stats().live, 1, 'always-on session is not idle-closed');
  assert.equal(sdk.spawned[0].closed, false);

  const second = await send(pool, 'a', 'two');
  assert.equal(sdk.spawned.length, 1, 'pinning did not restart the process');
  assert.equal(second.result.result, 'echo:two');
  assert.deepEqual(sdk.spawned[0].prompts, ['one', 'two']);

  // Unpin while live: still no restart on immediate next turn, then idle-closes.
  pinned.delete('a');
  const third = await send(pool, 'a', 'three');
  assert.equal(sdk.spawned.length, 1, 'unpinning did not restart the process');
  assert.equal(third.result.result, 'echo:three');
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(pool.stats().live, 0, 'closes normally once unmarked and idle');
  assert.equal(sdk.spawned[0].closed, true);
  await pool.shutdown();
});

// A session whose messages the test sends itself.
function manualSdk(replies = {}) {
  const queued = [];
  let wake = () => {};
  const sdk = { prompts: [], calls: [], options: null, closed: false };
  sdk.say = (message) => {
    queued.push({ session_id: 's', ...message });
    wake();
  };
  sdk.response = (id) => sdk.say({ type: 'stream_event', event: { type: 'message_start', message: { id } } });
  sdk.result = (message, extra) =>
    sdk.say({ type: 'result', subtype: 'success', result: 'ok', user_message_uuid: message.uuid, ...extra });
  sdk.query = ({ prompt, options }) => {
    sdk.options = options;
    (async () => {
      for await (const message of prompt) sdk.prompts.push(message);
    })();
    const iterator = (async function* read() {
      while (!sdk.closed) {
        while (queued.length) yield queued.shift();
        await new Promise((resolve) => {
          wake = resolve;
        });
      }
    })();
    const session = {
      [Symbol.asyncIterator]: () => iterator,
      close() {
        sdk.closed = true;
        wake();
      },
    };
    for (const name of [
      'interrupt', 'cancelAsyncMessage', 'stopTask', 'setModel', 'applyFlagSettings',
      'setPermissionMode', 'initializationResult', 'reinitialize',
    ]) {
      session[name] = async (...args) => {
        sdk.calls.push([name, ...args]);
        return typeof replies[name] === 'function' ? replies[name](sdk) : replies[name];
      };
    }
    return session;
  };
  return sdk;
}

// Long enough for everything already sent to be read.
const settled = () => new Promise((resolve) => setTimeout(resolve, 10));

test('a message added to a running turn shows before the next response and is not answered twice', async () => {
  const sdk = manualSdk();
  const pool = makePool(sdk);
  assert.equal(pool.steer('a', 'more', '> more'), false, 'nothing runs yet');
  const seen = [];
  const turn = send(pool, 'a', 'one', { onMessage: (message) => seen.push(message) });
  await settled();
  sdk.response('m1');
  await settled();
  assert.equal(pool.steer('a', 'more', '> more'), true);
  sdk.say({ type: 'assistant', message: { id: 'm1', content: [] } });
  sdk.response('m2');
  // One result answers both, and names either.
  await settled();
  sdk.result(sdk.prompts[1], { user_message_uuids: sdk.prompts.map((prompt) => prompt.uuid) });
  assert.equal((await turn).result.result, 'ok');
  assert.deepEqual(sdk.prompts.map((prompt) => prompt.message.content), ['one', 'more']);
  assert.deepEqual(
    seen.map((message) => message.text || message.type),
    ['stream_event', 'assistant', '> more', 'stream_event'],
  );
  assert.equal(pool.steer('a', 'late', '> late'), false, 'the turn is over');
  await pool.shutdown();
});

test('stopping a turn takes back a message Claude has not read', async () => {
  const sdk = manualSdk({ interrupt: (self) => ({ still_queued: self.prompts.map((prompt) => prompt.uuid) }) });
  const pool = makePool(sdk);
  const controller = new AbortController();
  const seen = [];
  const turn = send(pool, 'a', 'one', {
    signal: controller.signal, onMessage: (message) => seen.push(message.text),
  });
  await settled();
  pool.steer('a', 'more', '> more');
  await settled();
  controller.abort();
  await settled();
  sdk.result(sdk.prompts[0], { is_error: true });
  await assert.rejects(turn, { code: 'AGENT_CANCELLED' });
  assert.deepEqual(
    sdk.calls.filter(([name]) => name === 'cancelAsyncMessage'),
    [['cancelAsyncMessage', sdk.prompts[1].uuid]],
    'only the added message, not one that waits its turn',
  );
  assert.deepEqual(seen, ['> more'], 'what was typed stays in the reply');
  await pool.shutdown();
});

test('a message Claude reads after the turn ended opens a turn of its own', async () => {
  const sdk = manualSdk();
  const pool = makePool(sdk);
  const { onBackgroundTurn, firstStarted } = recordBackground();
  const turn = send(pool, 'a', 'one', { onBackgroundTurn });
  await settled();
  pool.steer('a', 'more', '> more');
  await settled();
  sdk.result(sdk.prompts[0]);
  await turn;
  // A subagent still at work is not Claude answering.
  sdk.say({ type: 'assistant', parent_tool_use_id: 'tool', message: { id: 'sub', content: [] } });
  sdk.response('m2');
  const background = await firstStarted;
  sdk.result(sdk.prompts[1]);
  await background.settled;
  assert.equal(background.asked, true, 'the user asked for this one');
  assert.deepEqual(background.messages.map((message) => message.text || message.type), ['> more', 'stream_event']);
  await pool.shutdown();
});

test('waiting for an answer does not use up the time limit of a turn', async () => {
  const sdk = manualSdk();
  const pool = makePool(sdk, { turnTimeoutMs: 60 });
  const asked = [];
  const turn = send(pool, 'a', 'one', {
    canUseTool: async (name, input, { background }) => {
      asked.push([name, background]);
      await new Promise((resolve) => setTimeout(resolve, 120));
      return { behavior: 'allow', updatedInput: input };
    },
  });
  await settled();
  const answer = await sdk.options.canUseTool('AskUserQuestion', { q: 1 }, { signal: null });
  assert.deepEqual(answer, { behavior: 'allow', updatedInput: { q: 1 } });
  sdk.result(sdk.prompts[0]);
  assert.equal((await turn).result.subtype, 'success');
  assert.deepEqual(asked, [['AskUserQuestion', false]]);
  await pool.shutdown();
});

test('the turn after an approved plan runs on the tier chosen for it', async () => {
  const sdk = manualSdk();
  const pool = makePool(sdk);
  const sdkOptions = { model: 'm', permissionMode: 'plan' };
  const updatedPermissions = [{ type: 'setMode', mode: 'auto', destination: 'session' }];
  const first = send(pool, 'a', 'one', {
    sdkOptions, canUseTool: async () => ({ behavior: 'allow', updatedPermissions }),
  });
  await settled();
  await sdk.options.canUseTool('ExitPlanMode', {}, { signal: null });
  sdk.result(sdk.prompts[0]);
  await first;
  const second = send(pool, 'a', 'two', { sdkOptions });
  await settled();
  sdk.result(sdk.prompts[1]);
  await second;
  assert.deepEqual(sdk.calls.at(-1), ['setPermissionMode', 'plan']);
  await pool.shutdown();
});

test('background tasks are listed from what the CLI reports, and can be stopped', async () => {
  const sdk = manualSdk();
  const limits = [];
  const pool = makePool(sdk, { onRateLimit: (info) => limits.push(info) });
  const turn = send(pool, 'a', 'one');
  await settled();
  sdk.say({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } });
  sdk.say({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: [{ task_id: 't1', description: 'npm run dev' }, { task_id: 't2', ambient: true }],
  });
  // A command in the foreground is a task too, but not a background one.
  sdk.say({ type: 'system', subtype: 'task_started', task_id: 't3' });
  sdk.result(sdk.prompts[0]);
  await turn;
  assert.deepEqual(pool.tasks('a').map((task) => task.task_id), ['t1']);
  assert.deepEqual(pool.tasks('b'), []);
  assert.equal(await pool.stopTask('a', 't2'), false);
  assert.equal(await pool.stopTask('a', 't1'), true);
  assert.deepEqual(sdk.calls.at(-1), ['stopTask', 't1']);
  assert.deepEqual(limits, [{ status: 'allowed' }]);
  await pool.shutdown();
});

test('inspecting reports what the CLI offers and nothing about the account', async () => {
  const offer = { models: [{ value: 'm' }], commands: [{ name: 'review' }] };
  const sdk = manualSdk({
    initializationResult: { ...offer, account: { email: 'someone' } },
    reinitialize: { fast_mode_disabled_reason: 'free', account: { email: 'someone' } },
  });
  const pool = makePool(sdk, { fastCheckMs: 1 });
  assert.deepEqual(await pool.inspect({ cwd: '/w' }), offer);
  assert.equal(sdk.closed, true, 'the process does not stay');
  assert.deepEqual(await pool.inspect({ cwd: '/w', fast: true }), { ...offer, fastOff: 'free' });
  assert.equal(sdk.options.persistSession, false);
  assert.deepEqual(sdk.prompts, [], 'it never gets a prompt');
  assert.equal(pool.stats().live, 0);
});
