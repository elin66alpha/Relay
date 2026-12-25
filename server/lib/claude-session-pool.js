'use strict';

// Persistent Claude sessions.
//
// Relay used to run one `claude --print --resume <id>` process per turn: the
// process died the moment the turn ended, so anything it started in the
// background (watchers, servers, long-running tasks) died with it, and every
// turn paid the cold-start cost of booting the CLI, its MCP servers, and the
// stored transcript.
//
// This pool keeps one live `query()` per scope instead, using the Agent SDK's
// streaming-input mode — the same thing a terminal session is: one process that
// stays open and takes message after message on stdin.
//
// The pool is a *cache*, never the source of truth. The session id in
// agent-sessions.json stays authoritative, so whenever a live process is
// missing, evicted, or dies, the next turn cold-starts with `resume: <id>` and
// behaves exactly like the old per-turn model. That keeps the failure mode of
// "no warm process" identical to Relay's previous behaviour rather than a new
// one.
const crypto = require('crypto');
const { boundedInteger } = require('./bounded-integer');
const { createSessionSlots } = require('./session-slots');

const DEFAULT_IDLE_MS = 15 * 60 * 1000;
const DEFAULT_MAX_LIVE = 3;
// After an interrupt, how long to wait for the CLI to wind the turn down
// cleanly before falling back to killing the process. Interrupt is the whole
// point of keeping the session alive, but cancel must never hang on it.
const INTERRUPT_GRACE_MS = 5000;
// Reading the context size is a local control request (~20 ms warm), but a
// wedged CLI must never hold a finished reply back.
const CONTEXT_READ_MS = 3000;
// A model change checks the new model online, so it gets longer than that.
const SWITCH_MS = 10_000;
const INSPECT_MS = 20_000;
// The CLI answers its handshake before it has checked whether the account may
// use Fast mode; the check takes a few hundred milliseconds.
const FAST_CHECK_MS = 1500;
// Tools whose answer comes from a person.
const ASKS_USER = new Set(['AskUserQuestion', 'ExitPlanMode']);

function cancelledError() {
  const err = new Error('request cancelled');
  err.code = 'AGENT_CANCELLED';
  return err;
}

function sessionLostError(cause) {
  const err = new Error(
    cause && cause.message ? cause.message : 'claude session ended',
  );
  err.code = 'CLAUDE_SESSION_LOST';
  if (cause) err.cause = cause;
  return err;
}

// Claude also runs turns nobody sent: when a background task (a background
// subagent, Monitor, or shell) finishes, and on resume after one was cut off.
// Those end in a result too, so a result answers the turn only when it names
// that turn's message. The CLI stamps it even when the message was folded into
// a turn of its own; older CLIs stamp nothing, and then a turn they started
// themselves is told apart by its origin.
//
// A turn Claude starts while the session is idle is a *background turn*: it
// opens on its first model response and closes on the next result. It is
// handed to the scope's `onBackgroundTurn`, and owns the stream until that
// result, since the CLI runs one turn at a time.
function answersTurn(turn, result) {
  if (result.user_message_uuid) return namesTurn(turn, result);
  return !result.origin || result.origin.kind === 'human';
}

// A result names the message that opened its turn and lists every message the
// turn took in, which includes one sent while another was running.
function namesTurn(turn, result) {
  return (
    result.user_message_uuid === turn.uuid ||
    (result.user_message_uuids || []).includes(turn.uuid)
  );
}

const TASK_ENDED = new Set(['completed', 'failed', 'killed']);

// Background tasks the CLI is still running for this session, by id. While any
// is, the session is not idle: closing it would kill that work. The CLI sends
// the whole list on every change; older ones only say when each task starts and
// ends. True when the last one ended.
function trackTasks(entry, message) {
  if (!message || message.type !== 'system') return false;
  const before = entry.tasks.size;
  if (message.subtype === 'background_tasks_changed') {
    entry.listsTasks = true;
    entry.tasks = new Map(
      message.tasks.filter((task) => !task.ambient).map((task) => [task.task_id, task]),
    );
  } else if (message.task_id && !entry.listsTasks) {
    const ended =
      message.subtype === 'task_notification' ||
      (message.subtype === 'task_updated' &&
        TASK_ENDED.has(message.patch && message.patch.status));
    if (message.subtype === 'task_started') entry.tasks.set(message.task_id, message);
    else if (ended) entry.tasks.delete(message.task_id);
  }
  return before > 0 && entry.tasks.size === 0;
}

// Whether a message is (part of) a new model response in the conversation
// itself. A subagent's messages carry the tool call that started it.
function isOwn(message) {
  return !message.parent_tool_use_id;
}

function startsResponse(message) {
  return message.type === 'stream_event' && message.event.type === 'message_start' && isOwn(message);
}

// The settings a running session can change. Everything else, like the
// acknowledgement full bypass needs, is fixed when its process starts.
function settingKeys(sdkOptions) {
  const { model, effort, permissionMode, settings, ...fixed } = sdkOptions || {};
  return {
    liveKey: JSON.stringify([model, effort, permissionMode, settings]),
    fixedKey: JSON.stringify(fixed),
  };
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Eviction order: sessions without background work first, then the least
// recently used.
function evictsBefore(a, b) {
  const aBusy = a.tasks.size > 0;
  if (aBusy !== (b.tasks.size > 0)) return !aBusy;
  return a.lastActivity < b.lastActivity;
}

// What the conversation occupies now, counted the way `/context` counts it;
// null when the session cannot say. The summary skips the per-category counts,
// which cost API calls.
async function readContext(entry) {
  if (entry.closed || typeof entry.query.getContextUsage !== 'function') return null;
  try {
    const usage = await withTimeout(
      entry.query.getContextUsage({ detail: 'summary' }), CONTEXT_READ_MS, 'context read timed out',
    );
    return usage ? { used: usage.totalTokens, size: usage.maxTokens } : null;
  } catch (_err) {
    return null;
  }
}

// stdin for one live session: an async iterable the SDK drains, that we push
// user messages into as turns arrive. Staying un-ended is what keeps the CLI
// process alive between turns.
function createInputQueue() {
  const pending = [];
  const waiters = [];
  let ended = false;
  return {
    // Returns the message's uuid, which the CLI echoes on the result that
    // answers it.
    push(text) {
      const message = {
        type: 'user',
        uuid: crypto.randomUUID(),
        message: { role: 'user', content: String(text) },
        parent_tool_use_id: null,
      };
      const waiter = waiters.shift();
      if (waiter) waiter({ value: message, done: false });
      else pending.push(message);
      return message.uuid;
    },
    end() {
      if (ended) return;
      ended = true;
      while (waiters.length) waiters.shift()({ value: undefined, done: true });
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (pending.length) {
            return Promise.resolve({ value: pending.shift(), done: false });
          }
          if (ended) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => waiters.push(resolve));
        },
      };
    },
  };
}

function createClaudeSessionPool(options = {}) {
  const env = options.env || process.env;
  // Explicit options win as given; only operator-supplied env values are
  // clamped to a sane range.
  const idleMs =
    options.idleMs ??
    boundedInteger(
      env.RELAY_CLAUDE_IDLE_MS,
      DEFAULT_IDLE_MS,
      10 * 1000,
      24 * 60 * 60 * 1000,
    );
  const maxLive =
    options.maxLive ??
    boundedInteger(env.RELAY_CLAUDE_MAX_LIVE, DEFAULT_MAX_LIVE, 1, 64);
  const now = options.now || (() => Date.now());
  const turnTimeoutMs = options.turnTimeoutMs || 60 * 60 * 1000;
  const interruptGraceMs = options.interruptGraceMs ?? INTERRUPT_GRACE_MS;

  // The SDK is ESM-only and the server is CommonJS, so it is loaded lazily via
  // dynamic import (works on every supported Node) and cached.
  let sdkPromise = null;
  function loadSdk() {
    if (options.sdk) return Promise.resolve(options.sdk);
    if (!sdkPromise) sdkPromise = import('@anthropic-ai/claude-agent-sdk');
    return sdkPromise;
  }

  const live = new Map();
  const slots = createSessionSlots({
    live,
    maxLive,
    idleMs,
    closeEntry,
    isBusy: (entry) => entry.turn || entry.background,
    keepAlive: (entry) => entry.tasks.size > 0,
    isAlwaysOn: options.isAlwaysOn,
    evictsBefore,
  });
  const {
    acquireSlot,
    releaseSlot,
    pumpWaiters,
    clearIdleTimer,
    scheduleIdleClose,
  } = slots;

  function settleTurn(entry, settle) {
    const turn = entry.turn;
    if (!turn) return;
    entry.turn = null;
    clearTimeout(turn.timer);
    if (turn.detachAbort) turn.detachAbort();
    settle(turn);
  }

  async function closeEntry(entry, err) {
    if (entry.closed) return;
    entry.closed = true;
    clearIdleTimer(entry);
    if (live.get(entry.key) === entry) live.delete(entry.key);
    settleTurn(entry, (turn) => {
      if (turn.cancelled) return turn.reject(cancelledError());
      const lost = sessionLostError(err);
      lost.stderr = entry.stderr;
      // Whether the user already saw part of this turn decides if it can be
      // silently re-run.
      lost.emitted = turn.emitted;
      return turn.reject(lost);
    });
    settleBackground(entry, (handle) => handle.fail(sessionLostError(err)));
    try {
      entry.input.end();
    } catch (_err) {
      // Already ended.
    }
    try {
      entry.query.close();
    } catch (_err) {
      // Already gone.
    }
    releaseSlot();
  }

  // Interrupt is best-effort: if the CLI does not wind the turn down promptly,
  // drop the whole session so cancel is never a hang.
  function interrupt(entry, stillRunning, reason) {
    deliverAdded(entry);
    Promise.resolve()
      .then(() => entry.query.interrupt())
      .then((receipt) => {
        // A message added to the stopped turn and not read yet would run as a
        // turn of its own.
        const queued = (receipt && receipt.still_queued) || [];
        return Promise.all(
          queued.filter((uuid) => entry.addedIds.has(uuid))
            .map((uuid) => entry.query.cancelAsyncMessage(uuid)),
        );
      })
      .catch(() => {})
      .then(() => {
        setTimeout(() => {
          if (stillRunning()) closeEntry(entry, reason).catch(() => {});
        }, interruptGraceMs).unref?.();
      });
  }

  function startBackground(entry) {
    const notices = entry.notices;
    entry.notices = [];
    const background = { handle: null, timer: null, held: [] };
    let handle = null;
    try {
      if (entry.onBackgroundTurn) {
        handle = entry.onBackgroundTurn({
          notices,
          // A message added too late for the last turn runs as one of its own.
          asked: entry.added.length > 0,
          interrupt: () => {
            if (entry.background !== background) return;
            interrupt(entry, () => entry.background === background, new Error('cancelled'));
          },
        });
      }
    } catch (err) {
      handle = null;
      if (!entry.messageErrorLogged) {
        entry.messageErrorLogged = true;
        console.warn(`[claude] failed to start background turn for ${entry.key}: ${err.message}`);
      }
    }
    clearIdleTimer(entry);
    // Tracked even with nobody to hand it to, so its messages never leak into
    // the next turn.
    background.handle = handle || { onMessage() {}, finish() {}, fail() {} };
    background.timer = setTimeout(() => {
      closeEntry(entry, new Error('background turn timed out')).catch(() => {});
    }, turnTimeoutMs);
    entry.background = background;
    if (typeof entry.background.timer.unref === 'function') {
      entry.background.timer.unref();
    }
  }

  function settleBackground(entry, settle) {
    const background = entry.background;
    if (!background) return;
    entry.background = null;
    clearTimeout(background.timer);
    try {
      settle(background.handle);
    } catch (err) {
      // The listener's failure must not take the session down.
      console.warn(`[claude] failed to settle background turn for ${entry.key}: ${err.message}`);
    }
    if (!entry.closed && !entry.turn) scheduleIdleClose(entry);
    pumpWaiters();
  }

  function routeMessage(entry, message) {
    if (message && message.session_id) entry.sessionId = message.session_id;
    entry.lastActivity = now();
    // The last background task ending starts a full idle window, so the turn
    // the CLI runs on its result is not cut short.
    if (trackTasks(entry, message) && !entry.turn && !entry.background) {
      scheduleIdleClose(entry);
    }
    if (!message) return;
    if (message.type === 'rate_limit_event') {
      try {
        if (options.onRateLimit) options.onRateLimit(message.rate_limit_info);
      } catch (_err) {
        // A by-product of the turn; failing to keep it must not end the session.
      }
      return;
    }
    // A response while nothing runs is Claude continuing on its own.
    if (
      !entry.turn && !entry.background &&
      (startsResponse(message) || (message.type === 'assistant' && isOwn(message)))
    ) {
      startBackground(entry);
    }
    if (startsResponse(message)) deliverAdded(entry);
    const turn = entry.turn;
    // A background turn keeps everything up to its own result, even once a
    // turn has been pushed behind it. The CLI runs one turn at a time, so any
    // result ends it. It may also fold the pushed message into it, and then
    // the result names that message: what came after the push is the pushed
    // turn's reply, not the background turn's, so it is held until the result
    // says whose it is. The background turn's reply would otherwise repeat it.
    const background = entry.background;
    if (background) {
      if (message.type !== 'result') {
        if (turn) background.held.push(message);
        else deliverBackground(entry, background, message);
        return;
      }
      const folded = !!turn && namesTurn(turn, message);
      if (!folded) {
        for (const held of background.held) deliverBackground(entry, background, held);
      }
      settleBackground(entry, (handle) => handle.finish(message));
      if (!folded) return;
      for (const held of background.held) deliverTurn(entry, turn, held);
    }
    if (!turn) {
      // What woke Claude up arrives before the turn it runs on it.
      if (message.type === 'system' && message.subtype === 'task_notification') {
        entry.notices.push(message);
      }
      return;
    }
    if (message.type === 'result') {
      if (!answersTurn(turn, message)) return;
      settleTurn(entry, (settled) => {
        if (settled.cancelled) settled.reject(cancelledError());
        else settled.resolve(message);
      });
      return;
    }
    deliverTurn(entry, turn, message);
  }

  function deliverBackground(entry, background, message) {
    try {
      background.handle.onMessage(message);
    } catch (err) {
      // A rendering failure must not take the session down.
      if (!entry.messageErrorLogged) {
        entry.messageErrorLogged = true;
        console.warn(`[claude] failed to deliver background message for ${entry.key}: ${err.message}`);
      }
    }
  }

  // Puts what the user added to a running turn into the reply, before the first
  // response that can have read it.
  function deliverAdded(entry) {
    for (const note of entry.added.splice(0)) routeMessage(entry, { type: 'note', text: note });
  }

  function deliverTurn(entry, turn, message) {
    // Only assistant messages reach the user, and they are what makes a silent
    // retry unsafe.
    if (message.type === 'assistant' || message.type === 'stream_event') turn.emitted = true;
    try {
      turn.onMessage(message);
    } catch (err) {
      // A rendering failure must not take the session down.
      if (!entry.messageErrorLogged) {
        entry.messageErrorLogged = true;
        console.warn(`[claude] failed to deliver turn message for ${entry.key}: ${err.message}`);
      }
    }
  }

  // Options every Claude process Relay starts shares. `argv` is the one way of
  // passing settings that every CLI version takes.
  function processOptions({ cwd, executablePath }) {
    return {
      cwd,
      settingsDelivery: 'argv',
      // Match what the plain CLI does: Claude Code's own system prompt and the
      // user's on-disk settings, CLAUDE.md, and MCP servers.
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      ...(executablePath ? { pathToClaudeCodeExecutable: executablePath } : {}),
    };
  }

  // Claude asks here before a tool call its tier does not settle, and for
  // everything only the user can answer.
  async function askHost(entry, name, input, { signal }) {
    const turn = entry.turn;
    // A turn waiting for a person is not working, so its time limit starts over
    // once they answer.
    const waits = turn && ASKS_USER.has(name);
    if (waits) clearTimeout(turn.timer);
    try {
      const answer = await entry.canUseTool(name, input, {
        signal,
        background: !turn || !!entry.background,
        deliver: (message) => routeMessage(entry, message),
      });
      // An approved plan changed the tier, so the next turn sets its own again.
      if (answer.updatedPermissions) entry.liveKey = null;
      return answer;
    } finally {
      if (waits && entry.turn === turn) startTurnTimer(entry, turn);
    }
  }

  async function spawnEntry(request) {
    // Load before taking a slot: nothing may await between acquireSlot() and
    // registering the entry, or two concurrent spawns both pass the cap check.
    const { query } = await loadSdk();
    await acquireSlot(request.key);
    const input = createInputQueue();
    const entry = {
      key: request.key,
      cwd: request.cwd,
      ...settingKeys(request.sdkOptions),
      sessionId: request.resumeId || null,
      tasks: new Map(),
      listsTasks: false,
      notices: [],
      // What the user added to the running turn and is not in the reply yet,
      // and the ids of all such messages.
      added: [],
      addedIds: new Set(),
      canUseTool: request.canUseTool,
      background: null,
      onBackgroundTurn: request.onBackgroundTurn || null,
      input,
      query: null,
      turn: null,
      idleTimer: null,
      closed: false,
      messageErrorLogged: false,
      lastActivity: now(),
    };
    // Reserve the slot before the first await so two concurrent callers can't
    // both slip past the cap.
    live.set(entry.key, entry);
    try {
      entry.query = query({
        prompt: input,
        options: {
          ...request.sdkOptions,
          ...processOptions(request),
          includePartialMessages: true,
          canUseTool: (name, input, context) => askHost(entry, name, input, context),
          ...(request.resumeId ? { resume: request.resumeId } : {}),
          stderr: (data) => {
            entry.stderr = `${entry.stderr || ''}${data}`.slice(-8192);
          },
        },
      });
    } catch (err) {
      await closeEntry(entry, err);
      throw err;
    }
    entry.reader = (async () => {
      try {
        for await (const message of entry.query) routeMessage(entry, message);
        await closeEntry(entry);
      } catch (err) {
        await closeEntry(entry, err);
      }
    })();
    return entry;
  }

  function startTurnTimer(entry, turn) {
    turn.timer = setTimeout(() => {
      settleTurn(entry, (settled) => {
        settled.resolve({
          type: 'result',
          subtype: 'timeout',
          is_error: true,
          result: `Timed out after ${Math.round(
            turnTimeoutMs / 60000,
          )} minutes and was stopped. Split the task or simplify the prompt.`,
        });
      });
      closeEntry(entry, new Error('turn timed out')).catch(() => {});
    }, turnTimeoutMs);
    if (typeof turn.timer.unref === 'function') turn.timer.unref();
  }

  function runTurn(entry, request) {
    return new Promise((resolve, reject) => {
      const turn = {
        uuid: null,
        onMessage: request.onMessage || (() => {}),
        emitted: false,
        cancelled: false,
        resolve,
        reject,
        timer: null,
        detachAbort: null,
      };
      entry.turn = turn;
      entry.lastActivity = now();
      // Notices nobody acted on yet are folded into this turn by the CLI.
      entry.notices = [];
      clearIdleTimer(entry);

      const stop = (reason) => {
        if (entry.turn !== turn) return;
        turn.cancelled = true;
        interrupt(entry, () => entry.turn === turn, reason);
      };

      const signal = request.signal;
      if (signal) {
        if (signal.aborted) {
          entry.turn = null;
          reject(cancelledError());
          scheduleIdleClose(entry);
          return;
        }
        const onAbort = () => stop(new Error('cancelled'));
        signal.addEventListener('abort', onAbort, { once: true });
        turn.detachAbort = () => signal.removeEventListener('abort', onAbort);
      }

      startTurnTimer(entry, turn);
      try {
        turn.uuid = entry.input.push(request.prompt);
      } catch (err) {
        settleTurn(entry, (settled) => settled.reject(err));
      }
    }).then(
      async (result) => {
        const context = await readContext(entry);
        entry.lastActivity = now();
        scheduleIdleClose(entry);
        pumpWaiters();
        return {
          result,
          sessionId: entry.sessionId,
          stderr: entry.stderr || '',
          context,
        };
      },
      (err) => {
        entry.lastActivity = now();
        if (!entry.closed) scheduleIdleClose(entry);
        pumpWaiters();
        throw err;
      },
    );
  }

  // Whether the live session can run this turn as it is, or after changing its
  // settings in place, which keeps the background tasks a restart would kill.
  async function adopt(entry, { cwd, sdkOptions }) {
    const { liveKey, fixedKey } = settingKeys(sdkOptions);
    if (entry.closed || entry.cwd !== cwd || entry.fixedKey !== fixedKey) return false;
    if (entry.liveKey === liveKey) return true;
    const { model, effort, permissionMode, settings } = sdkOptions;
    const change = async () => {
      await entry.query.setModel(model);
      // Keys left out keep their value, so what a setting turned on is cleared.
      await entry.query.applyFlagSettings({
        enableWorkflows: null, ...settings, effortLevel: effort || null,
      });
      const applied = await entry.query.setPermissionMode(permissionMode);
      if (applied && applied.mode && applied.mode !== permissionMode) {
        throw new Error(`the session stayed on ${applied.mode}`);
      }
    };
    try {
      await withTimeout(change(), SWITCH_MS, 'changing the settings timed out');
    } catch (_err) {
      return false;
    }
    entry.liveKey = liveKey;
    return !entry.closed;
  }

  // Run one turn on `key`, reusing the live session when there is one.
  async function send(request) {
    let entry = live.get(request.key);
    // The live session knows the current id (a brand-new or forked session gets
    // one the caller has not stored yet), so prefer it over the caller's.
    let resumeId = (entry && entry.sessionId) || request.resumeId;
    if (entry && !(await adopt(entry, request))) {
      // A restart resumes the same conversation under the new settings.
      await closeEntry(entry);
      entry = null;
    }
    const warm = !!entry;
    // A restart resumes the conversation it replaced; the live session's id
    // wins over the caller's, which may be one turn behind.
    if (!entry) entry = await spawnEntry({ ...request, resumeId });
    // The latest turn says where a later background turn is delivered and how
    // Claude's questions are answered.
    entry.onBackgroundTurn = request.onBackgroundTurn || null;
    entry.canUseTool = request.canUseTool;
    try {
      return await runTurn(entry, request);
    } catch (err) {
      const lost = err && err.code === 'CLAUDE_SESSION_LOST' && !err.emitted;
      if (!warm || !lost) throw err;
      // A warm session died before producing anything. Fall back to the cold
      // path so a stale pooled process is never worse than no pool at all.
      const fresh = await spawnEntry({ ...request, resumeId });
      return runTurn(fresh, request);
    }
  }

  // Adds a message to the turn that is running. Claude reads it after the tool
  // call it is on; `note` is how the reply shows it. False when nothing runs.
  function steer(key, text, note) {
    const entry = live.get(key);
    const turn = entry && (entry.turn || entry.background);
    if (!turn || turn.cancelled) return false;
    entry.addedIds.add(entry.input.push(text));
    entry.added.push(note);
    // Re-running only the prompt would drop this message.
    turn.emitted = true;
    return true;
  }

  function tasks(key) {
    const entry = live.get(key);
    return entry ? [...entry.tasks.values()] : [];
  }

  async function stopTask(key, taskId) {
    const entry = live.get(key);
    if (!entry || !entry.tasks.has(taskId)) return false;
    await entry.query.stopTask(taskId);
    return true;
  }

  // What the CLI offers in a directory: its models, its slash commands and,
  // with `fast`, why Fast mode is off. Asked of a process that never gets a
  // prompt, so it costs no tokens, and started without the user's hooks and MCP
  // servers. The answer also names the account, so nothing else of it is passed on.
  async function inspect({ cwd, executablePath, fast = false }) {
    const { query } = await loadSdk();
    const input = createInputQueue();
    const probe = query({
      prompt: input,
      options: {
        ...processOptions({ cwd, executablePath }),
        persistSession: false,
        strictMcpConfig: true,
        // The reason Fast mode is off is only given to a session that asks for it.
        settings: { fastMode: true, disableAllHooks: true },
      },
    });
    const ask = async () => {
      const { models, commands } = await probe.initializationResult();
      if (!fast) return { models, commands };
      await new Promise((resolve) => setTimeout(resolve, options.fastCheckMs ?? FAST_CHECK_MS));
      const { fast_mode_disabled_reason: fastOff } = await probe.reinitialize().catch(() => ({}));
      return { models, commands, fastOff };
    };
    try {
      return await withTimeout(ask(), INSPECT_MS, 'claude did not answer');
    } finally {
      input.end();
      probe.close();
    }
  }

  // Drop the live process for a scope. With `purge`, also make a best-effort
  // request to delete the stored transcript.
  async function forget(key, opts = {}) {
    const entry = live.get(key);
    const sessionId = opts.sessionId || (entry && entry.sessionId) || null;
    const cwd = opts.cwd || (entry && entry.cwd) || undefined;
    if (entry) await closeEntry(entry);
    if (!opts.purge || !sessionId) return false;
    try {
      const { deleteSession } = await loadSdk();
      await deleteSession(sessionId, cwd ? { dir: cwd } : undefined);
      return true;
    } catch (_err) {
      // The transcript may already be gone; the scope is dropped either way.
      return false;
    }
  }

  async function shutdown() {
    await Promise.all([...live.values()].map((entry) => closeEntry(entry)));
  }

  function stats() {
    return {
      live: live.size,
      maxLive,
      idleMs,
      waiting: slots.waiting,
      keys: [...live.keys()],
    };
  }

  return { send, steer, tasks, stopTask, inspect, forget, shutdown, stats };
}

module.exports = { createClaudeSessionPool };
