'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const { getDefaultWorkdir, assertInsideWorkspace } = require('./workdir');
const {
  claudePlanChoices,
  claudeSdkOptions,
  acpSessionOptions,
  codexSessionOptions,
} = require('./agent-options');
const { createJsonStore } = require('./json-store');
const {
  hermesModelOptions,
  parseClaudeCatalog,
  parseOpenCodeModels,
  parseAgyModels,
  recordCursorCatalog,
  recordReportedModels,
} = require('./model-discovery');
const {
  CURSOR_CONFIG_DIR,
  cliCommand,
  executableInPath,
  locateBin,
} = require('./cli-paths');
const { createClaudeSessionPool } = require('./claude-session-pool');
const { createAcpSessionPool } = require('./acp-session-pool');
const { createCodexSessionPool } = require('./codex-session-pool');
const { alwaysOnSessions } = require('./always-on-sessions');
const {
  readAgyContext,
  readAgyTrajectory,
  answerAgyInteraction,
  cancelAgyInvocation,
  agyContextFromTrajectory,
  rememberClaudeLimits,
} = require('./usage');

const TIMEOUT_MS = parseInt(
  process.env.AGENT_TIMEOUT_MS || String(60 * 60 * 1000),
  10,
);

// Persistent CLI sessions: each session key keeps one continuous conversation.
// Keys are scoped by workdir + agent + optional chat session id. clearSession
// lets the app start a fresh machine-side conversation after history is cleared.
const SESSION_FILE = path.join(__dirname, '..', 'agent-sessions.json');

class AgentCancelledError extends Error {
  constructor() {
    super('request cancelled');
    this.name = 'AgentCancelledError';
    this.code = 'AGENT_CANCELLED';
  }
}

// Raised when an agent CLI has no logged-in account / no usable API key, so the
// caller can surface a real "log in on the host" state instead of returning the
// raw CLI error as if it were the assistant's reply.
class AgentAuthError extends Error {
  constructor(agentKey) {
    super(`${agentKey} is not logged in`);
    this.name = 'AgentAuthError';
    this.code = 'NOT_LOGGED_IN';
    this.agent = agentKey;
  }
}

// Heuristic detection of "the CLI has no logged-in account / no API key". The
// CLIs expose no machine-readable signal for this, so we match the human
// messages they print. Kept deliberately auth-specific so it never swallows the
// separate "resumed session not found" messages, which are handled on their own.
const AUTH_ERROR_RE = new RegExp(
  [
    'not logged in',
    'not authenticated',
    'please log\\s?in',
    'please sign in',
    '(?:must|need to) log\\s?in',
    'run\\s+`?(?:claude|codex)?\\s*login`?',
    '/login\\b',
    'login (?:required|expired)',
    'unauthorized',
    'authentication (?:failed|required|error)',
    'invalid api key',
    '(?:missing|no) api key',
  ].join('|'),
  'i',
);

function isAuthError(text) {
  return AUTH_ERROR_RE.test(String(text || ''));
}

// Cached, atomic store for the resumable-session map. The cache keeps the
// per-turn getSession lookup off the disk, and the atomic write means a crash
// mid-save can't truncate the file.
const sessionStore = createJsonStore(SESSION_FILE, { defaultValue: {} });

function getSession(sessionKey) {
  return sessionStore.load()[sessionKey] || null;
}

function setSession(sessionKey, value) {
  sessionStore.mutate((sessions) => {
    sessions[sessionKey] = value;
  });
}

function clearSession(sessionKey) {
  if (!(sessionKey in sessionStore.load())) return false;
  sessionStore.mutate((sessions) => {
    delete sessions[sessionKey];
  });
  return true;
}

function emit(onEvent, event) {
  if (typeof onEvent !== 'function' || !event) return;
  try {
    if (typeof event === 'string') {
      onEvent({ type: 'progress', line: event });
    } else {
      onEvent(event);
    }
  } catch (_err) {
    // Progress callbacks should not affect the running agent.
  }
}

function oneLine(value, max = 100) {
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}...` : text;
}

// Shared tail for every runner: resolve the __retry marker (a stale resumed
// session was cleared — run the turn once more from scratch) and the
// __authError marker (raise a typed error instead of returning CLI text).
function finishRun(resultPromise, { agentKey, onEvent, retry }) {
  return resultPromise.then((result) => {
    if (result && result.__retry && retry) {
      emit(onEvent, 'The old session is no longer valid. Retrying with a new session...');
      return retry();
    }
    if (result && result.__authError) throw new AgentAuthError(agentKey);
    return result;
  });
}

function toolBrief(name, input) {
  const data = input || {};
  let detail;
  if (name === 'Bash') detail = data.command || '';
  else if (
    name === 'Read' ||
    name === 'Edit' ||
    name === 'Write' ||
    name === 'NotebookEdit'
  ) {
    detail = data.file_path || '';
  } else if (name === 'Grep' || name === 'Glob') {
    detail = data.pattern || data.glob || '';
  } else if (name === 'Task') {
    detail = data.description || '';
  } else if (name === 'WebFetch' || name === 'WebSearch') {
    detail = data.url || data.query || '';
  } else {
    detail = Object.keys(data).slice(0, 2).join(', ');
  }
  return `${name}${detail ? `: ${oneLine(detail, 80)}` : ''}`;
}

// Relay drives whichever `claude` the host has installed and logged into, so
// the SDK is pointed at that binary instead of the copy it ships — same
// version, same auth, same settings as the CLI shown in the app. Falling back
// to null lets the SDK resolve its own bundled binary.
function claudeExecutablePath() {
  if (process.env.RELAY_CLAUDE_BIN) return process.env.RELAY_CLAUDE_BIN;
  // The SDK runs a .js path with Node itself, so an npm launcher on Windows
  // (claude.cmd) becomes the script it wraps.
  const command = cliCommand('claude');
  if (command && command.cmd === process.execPath) return command.args[0];
  return executableInPath('claude') || locateBin('claude');
}

// One live CLI process per scope, reused across turns instead of respawned per
// turn. See claude-session-pool.js for the lifecycle and why the pool is only
// ever a cache over the stored session id.
const isAlwaysOn = (key) => alwaysOnSessions.has(key);

const claudePool = createClaudeSessionPool({
  turnTimeoutMs: TIMEOUT_MS,
  isAlwaysOn,
  onRateLimit: rememberClaudeLimits,
});

// opencode, hermes, agy, and cursor each ship an `acp` subcommand: the same idea as
// the Claude SDK over a different protocol — one process that stays open and
// takes turn after turn. See acp-session-pool.js. ACP itself has no delete, so
// the purge path shells out to each CLI that has a delete command.
const opencodePool = createAcpSessionPool({
  agentKey: 'opencode',
  turnTimeoutMs: TIMEOUT_MS,
  isAlwaysOn,
  command: () => {
    return cliCommand('opencode', ['acp']);
  },
  deleteCommand: (sessionId) => {
    return cliCommand('opencode', ['session', 'delete', sessionId]);
  },
});

const agyPool = createAcpSessionPool({
  agentKey: 'agy',
  turnTimeoutMs: TIMEOUT_MS,
  isAlwaysOn,
  command: () => {
    return cliCommand('agy', ['acp', '--process-per-session']);
  },
  trajectory: {
    readTrajectory: readAgyTrajectory,
    answerInteraction: answerAgyInteraction,
    cancelInvocation: cancelAgyInvocation,
    contextFromTrajectory: agyContextFromTrajectory,
  },
});

const hermesPool = createAcpSessionPool({
  agentKey: 'hermes',
  turnTimeoutMs: TIMEOUT_MS,
  isAlwaysOn,
  command: () => {
    return cliCommand('hermes', ['acp']);
  },
  deleteCommand: (sessionId) => {
    return cliCommand('hermes', ['sessions', 'delete', '--yes', sessionId]);
  },
});

// Relay's Cursor keeps its config and ACP sessions in CURSOR_CONFIG_DIR (see
// cli-paths.js), never in the host user's own Cursor directory.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Cursor has no delete command or ACP call. Each ACP session is one directory
// under acp-sessions, so purging a chat removes that directory.
async function deleteCursorSession(sessionId) {
  if (!UUID_RE.test(sessionId)) return false;
  await fs.promises.rm(path.join(CURSOR_CONFIG_DIR, 'acp-sessions', sessionId), {
    recursive: true,
    force: true,
  });
  return true;
}

// Cursor applies a model, effort and speed to its whole process, not to one
// session. Each distinct choice therefore gets a process of its own, and scopes
// that share a choice share it, as with every other ACP agent. A scope whose
// choice changes leaves its old process and resumes in the new one.
const cursorPools = new Map(); // JSON of the config options -> pool
const cursorScopes = new Map(); // scope key -> the pool key it last ran in

function cursorPoolFor(poolKey) {
  let pool = cursorPools.get(poolKey);
  if (!pool) {
    pool = createAcpSessionPool({
      agentKey: 'cursor',
      turnTimeoutMs: TIMEOUT_MS,
      isAlwaysOn,
      // Cursor's CLI is named `agent` and opens no session until the client
      // authenticates with the host login.
      authMethod: 'cursor_login',
      clientMeta: { parameterizedModelPicker: true },
      modelsMethod: 'cursor/list_available_models',
      skipQuestions: true,
      command: () => {
        const command = cliCommand('agent', ['acp']);
        return command ? { ...command, env: { CURSOR_CONFIG_DIR } } : null;
      },
    });
    cursorPools.set(poolKey, pool);
  }
  return pool;
}

function cursorPoolKey(settings) {
  return JSON.stringify(acpSessionOptions('cursor', settings).configOptions);
}

// The pool interface purgeSession and shutdownPools expect, over every Cursor
// process.
const cursorPool = {
  async forget(key, opts = {}) {
    const poolKey = cursorScopes.get(key);
    cursorScopes.delete(key);
    if (poolKey !== undefined) await cursorPools.get(poolKey).forget(key);
    if (!opts.purge || !opts.sessionId) return false;
    return deleteCursorSession(opts.sessionId).catch(() => false);
  },
  shutdown() {
    return Promise.all([...cursorPools.values()].map((pool) => pool.shutdown()));
  },
};

function cliOutput(bin, args) {
  return new Promise((resolve, reject) => {
    const command = cliCommand(bin, args);
    if (!command) {
      reject(new Error(`${bin} is not installed`));
      return;
    }
    execFile(
      command.cmd,
      command.args,
      { timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(String(stdout).trim())),
    );
  });
}

// Catalogs that belong to the account or the host config rather than the
// binary, so discovery cannot read them from files: Claude's from its handshake,
// Cursor's over ACP, OpenCode's from `opencode models` (free models change
// server-side, and it lists every provider configured on the host), and Hermes'
// configured model.
const CATALOG_FETCHERS = {
  claude: {
    bin: 'claude',
    fetch: () =>
      claudePool
        .inspect({
          cwd: getDefaultWorkdir(), executablePath: claudeExecutablePath(), fast: true,
        })
        .then((info) => recordReportedModels('claude', parseClaudeCatalog(info))),
  },
  agy: {
    bin: 'agy',
    fetch: (bin) => cliOutput(bin, ['models']).then((out) =>
      recordReportedModels('agy', parseAgyModels(out))),
  },
  cursor: {
    bin: 'agent',
    fetch: () =>
      cursorPoolFor(cursorPoolKey({})).callDriver('listModels').then(recordCursorCatalog),
  },
  opencode: {
    bin: 'opencode',
    fetch: (bin) =>
      cliOutput(bin, ['models']).then((out) =>
        recordReportedModels('opencode', parseOpenCodeModels(out)),
      ),
  },
  hermes: {
    bin: 'hermes',
    fetch: async (bin) => {
      const [model, provider] = await Promise.all([
        cliOutput(bin, ['config', 'get', 'model.default']),
        cliOutput(bin, ['config', 'get', 'model.provider']).catch(() => ''),
      ]);
      recordReportedModels('hermes', hermesModelOptions(model, provider));
    },
  },
};

// Fetched at startup, after a CLI update (force), and when the picker opens,
// at most once per CATALOG_TTL_MS per agent.
const CATALOG_TTL_MS = 10 * 60 * 1000;
const catalogRefreshes = new Map();

function refreshAgentModels(agentKey, { force = false } = {}) {
  const fetcher = CATALOG_FETCHERS[agentKey];
  if (!fetcher) return Promise.resolve();
  const state = catalogRefreshes.get(agentKey) || { at: 0, pending: null };
  catalogRefreshes.set(agentKey, state);
  if (state.pending) return state.pending;
  if (!force && Date.now() - state.at < CATALOG_TTL_MS) return Promise.resolve();
  if (!locateBin(fetcher.bin)) return Promise.resolve();
  state.at = Date.now();
  state.pending = fetcher
    .fetch(fetcher.bin)
    .catch(() => {})
    .finally(() => {
      state.pending = null;
    });
  return state.pending;
}

// Slash commands Relay has a control of its own for.
const HIDDEN_COMMANDS = new Set(['clear', 'model', 'effort', 'fast']);
const commandLists = new Map(); // work directory -> { at, list: Promise }

// The slash commands Claude takes in a work directory: its own, the user's, the
// project's and the plugins'. Asked for when someone types `/`, and kept as long
// as a model catalog. The other agents publish no such list.
function agentCommands(agentKey, workdir) {
  if (agentKey !== 'claude') return Promise.resolve([]);
  const cwd = workdir || getDefaultWorkdir();
  const known = commandLists.get(cwd);
  if (known && Date.now() - known.at < CATALOG_TTL_MS) return known.list;
  const list = claudePool
    .inspect({ cwd, executablePath: claudeExecutablePath() })
    .then(({ commands }) =>
      commands
        .filter(({ name }) => !HIDDEN_COMMANDS.has(name) && !name.startsWith('__'))
        .map(({ name, description, argumentHint }) => ({
          name,
          description: oneLine(description || '', 160),
          argumentHint: oneLine(argumentHint || '', 60),
        })),
    );
  commandLists.set(cwd, { at: Date.now(), list });
  list.catch(() => commandLists.delete(cwd));
  return list;
}

// codex speaks its own app-server protocol rather than ACP, but the pool
// mechanics are shared. See codex-session-pool.js.
let accountListener;
const codexPool = createCodexSessionPool({
  onAccountEvent: (method) => accountListener?.(method),
  agentKey: 'codex',
  turnTimeoutMs: TIMEOUT_MS,
  isAlwaysOn,
  command: () => {
    return cliCommand('codex', [
      'app-server',
      '-c', 'features.multi_agent_v2=true',
      '-c', 'features.wake_on_agent_messages=true',
    ]);
  },
});

// A manual credential recheck can arrive from more than one client at once.
// Managed ChatGPT refresh tokens may rotate, so collapse concurrent forced
// refreshes onto one app-server request instead of racing them.
let codexAccountRefresh = null;
function inspectCodexAccount(options = {}) {
  const refreshToken = options.refreshToken === true;
  if (!refreshToken) return codexPool.readAccount({ refreshToken: false });
  if (codexAccountRefresh) return codexAccountRefresh;
  const pending = codexPool.readAccount({ refreshToken: true }).finally(() => {
    if (codexAccountRefresh === pending) codexAccountRefresh = null;
  });
  codexAccountRefresh = pending;
  return pending;
}

// Agents whose sessions Relay hosts itself, so deleting a chat can request
// machine-side transcript deletion instead of only forgetting its id.
const SESSION_POOLS = {
  claude: claudePool,
  opencode: opencodePool,
  hermes: hermesPool,
  agy: agyPool,
  cursor: cursorPool,
  codex: codexPool,
};

// Clear Relay's scope and ask the integration to delete its CLI-side transcript.
// External deletion is best effort, but omitting the request would always leave
// the forgotten transcript on disk and potentially resumable.
async function purgeSession(sessionKey, options = {}) {
  const pool = SESSION_POOLS[String(options.agentKey || '')];
  if (!pool) return clearSession(sessionKey);
  const prior = getSession(sessionKey);
  const cleared = clearSession(sessionKey);
  await pool.forget(
    sessionKey,
    prior && prior.id
      ? {
          purge: true,
          sessionId: prior.id,
          cwd: options.workdir || getDefaultWorkdir(),
        }
      : {},
  );
  return cleared;
}

// Close every live agent process. Called on shutdown so a restart never leaves
// orphaned CLI processes holding memory.
function shutdownPools() {
  return Promise.all(
    Object.values(SESSION_POOLS).map((pool) =>
      pool.shutdown().catch(() => {}),
    ),
  );
}

// Turn Claude's SDK messages into run events. A turn can contain several
// assistant messages (Claude's mid-task follow-up notes, then a final summary).
// Each distinct message id marks a new segment; emitting a `segment` boundary
// lets the app keep every message with its own timestamp instead of collapsing
// them into the final result text. Text goes out token by token; the finished
// block that follows only adds what was never streamed, like the output of a
// slash command.
// shortcut: text of a response the CLI later replaces (`supersedes`) stays in
// the reply; drop it here once replies can lose a segment.
function claudeEventEmitter(onEvent) {
  let messageId = null;
  let streamed = false;
  const open = (id) => {
    if (messageId !== null && id !== messageId) emit(onEvent, { type: 'segment' });
    messageId = id;
  };
  return (event) => {
    // A subagent's messages carry the tool call that started it. They show as
    // steps; the reply is Claude's own text.
    const own = !event.parent_tool_use_id;
    if (event.type === 'stream_event') {
      const part = event.event;
      if (!own) return;
      if (part.type === 'message_start') open(part.message.id);
      else if (part.type === 'content_block_start') streamed = false;
      else if (part.type === 'content_block_delta' && part.delta.type === 'text_delta') {
        streamed = true;
        emit(onEvent, { type: 'delta', text: part.delta.text });
      }
    } else if (event.type === 'assistant' && event.message && Array.isArray(event.message.content)) {
      // An API error Claude Code reports as a message; the result repeats it.
      if (event.error) return;
      if (own) open(event.message.id || 'msg');
      for (const block of event.message.content) {
        if (block.type === 'text' && block.text && own) {
          if (!streamed) emit(onEvent, { type: 'delta', text: block.text });
          streamed = false;
          emit(onEvent, `Claude: ${oneLine(block.text)}`);
        } else if (block.type === 'tool_use') {
          emit(onEvent, `Tool: ${toolBrief(block.name, block.input)}`);
        }
      }
    } else if (event.type === 'note') {
      // Text Relay adds between two of Claude's messages.
      open(event);
      emit(onEvent, { type: 'delta', text: event.text });
    } else if (event.type === 'refused') {
      emit(onEvent, `Blocked (needs approval): ${toolBrief(event.name, event.input)}`);
    } else if (event.type === 'system' && event.subtype === 'permission_denied') {
      // Refused by Claude Code itself: the Auto tier's check, or a deny rule.
      const reason = event.decision_reason || '';
      emit(onEvent, `Blocked: ${event.tool_name}${reason ? ` (${oneLine(reason)})` : ''}`);
    }
  };
}

function quote(text) {
  return String(text).trim().split('\n').map((line) => `> ${line}`).join('\n');
}

// A turn an agent ran on its own, usually on a background task it started
// finishing. It reaches the conversation only once the agent writes text, so a
// turn that only runs tools stays invisible. `start` receives what woke Claude
// up as progress lines, a `run` that replays the buffered events into the
// conversation's turn and settles with the reply, and a `cancel` that
// interrupts the turn, after which `run` rejects as cancelled.
function backgroundTurn(start, progressLines, interrupt) {
  const buffered = [];
  let sink = null;
  let started = false;
  let cancelled = false;
  let settle;
  const done = new Promise((resolve) => {
    settle = resolve;
  });
  const begin = () => {
    if (started) return;
    started = true;
    start({
      progressLines,
      run(emitEvent) {
        for (const event of buffered.splice(0)) emitEvent(event);
        sink = emitEvent;
        return done.then(({ text, error }) => {
          if (cancelled) throw new AgentCancelledError();
          if (error) throw error;
          return text;
        });
      },
      cancel() {
        cancelled = true;
        interrupt();
      },
    });
  };
  return {
    onEvent(event) {
      if (sink) return sink(event);
      buffered.push(event);
      if (event.type === 'delta') begin();
    },
    finish(text) {
      settle({ text });
    },
    fail() {
      settle({ text: '' });
    },
    // The agent reported an error, which shows even before any text.
    failWith(error) {
      begin();
      settle({ error });
    },
  };
}

function claudeBackgroundTurn(start, notices, interrupt, asked = false) {
  const lines = notices
    .map((notice) => oneLine(notice.summary || notice.status || ''))
    .filter(Boolean)
    .map((summary) => `Background task: ${summary}`);
  const background = backgroundTurn(
    start, lines.length || asked ? lines : ['Claude continued on its own.'], interrupt,
  );
  return {
    onMessage: claudeEventEmitter(background.onEvent),
    finish(result) {
      if (result.is_error) background.failWith(new Error(claudeResultText(result)));
      // The streamed text stands in when the result has none.
      else background.finish(claudeResultText(result));
    },
    fail: background.fail,
  };
}

// What a result says: the reply, or why there is none.
function claudeResultText(result) {
  if (typeof result.result === 'string' && result.result.trim()) return result.result.trim();
  return (result.errors || [])
    .filter((line) => !line.startsWith('[ede_diagnostic]'))
    .join('\n')
    .trim();
}

const NOBODY_ANSWERS =
  'Nobody is here to answer. Do not ask again in this turn. Decide yourself when it is safe ' +
  'to; otherwise end your turn with the question written out as text.';
const PLAN_WAITS =
  'The plan has been shown to the user, who will answer in a later message. End your turn now, ' +
  'without repeating the plan.';
const NOT_ALLOWED =
  "This chat's permission setting does not allow this, and nobody can approve it here. Do not " +
  'retry it or work around it; go on without it and say what you left out.';

// Answers what Claude asks its host. Only its questions and its plans go to the
// user, through `onAsk`; it is missing for turns nobody watches, like scheduled
// messages and Swarm members. A tool call is settled by the chat's tier: Claude
// Code asks only about what the tier does not allow. `onTier` receives the tier
// an approved plan is carried out on.
function claudeToolGate(sdkOptions, onAsk, onTier) {
  let mode = sdkOptions.permissionMode;
  const allow = (updatedInput, extra) => ({ behavior: 'allow', updatedInput, ...extra });
  const deny = (message) => ({ behavior: 'deny', message });
  const setMode = (next) => ({
    updatedPermissions: [{ type: 'setMode', mode: next, destination: 'session' }],
  });

  const answerQuestions = async (input, ask) => {
    const questions = (input.questions || []).map((item) => ({
      header: item.header,
      question: item.question,
      multiSelect: item.multiSelect === true,
      options: (item.options || []).map(({ label, description }) => ({ label, description })),
    }));
    const answer = await ask({ kind: 'question', questions });
    if (!answer) return deny(NOBODY_ANSWERS);
    if (answer.text) return deny(`The user answered in their own words: ${answer.text}`);
    return allow({
      ...input,
      answers: Object.fromEntries(
        questions.map((item, index) => [item.question, answer.choices[index].join(', ')]),
      ),
    });
  };

  const answerPlan = async (input, ask, deliver) => {
    const plan = String(input.plan || '').trim();
    if (plan) deliver({ type: 'note', text: plan });
    const tiers = claudePlanChoices();
    const answer = await ask({
      kind: 'plan',
      questions: [{
        question: '',
        options: tiers.map(({ id, label, description }) => ({ id, label, description })),
      }],
    });
    if (answer && answer.text) return deny(`The user wants the plan changed: ${answer.text}`);
    const tier = answer && tiers.find(({ label }) => label === answer.choices[0][0]);
    if (tier) {
      mode = tier.mode;
      onTier(tier.id);
      // A process started without the bypass acknowledgement cannot switch to
      // it, so for the rest of this turn its requests are approved here.
      const needsHost = mode === 'bypassPermissions' && !sdkOptions.allowDangerouslySkipPermissions;
      return allow(input, setMode(needsHost ? 'acceptEdits' : mode));
    }
    // Claude planned on its own in a chat that needs no approval.
    if (mode === 'bypassPermissions') return allow(input, setMode(mode));
    return deny(PLAN_WAITS);
  };

  return async (name, input, { signal, background, deliver }) => {
    const watched = onAsk && !background;
    const ask = async (question) => {
      const answer = watched ? await onAsk(question, signal) : null;
      if (answer) deliver({ type: 'note', text: quote(askSummary(question, answer)) });
      return answer;
    };
    if (name === 'AskUserQuestion') return answerQuestions(input, ask);
    if (name === 'ExitPlanMode') return answerPlan(input, ask, deliver);
    // Planning first is stricter than any tier, so it only needs someone to
    // approve the plan.
    if (mode === 'bypassPermissions' || (name === 'EnterPlanMode' && watched)) return allow(input);
    deliver({ type: 'refused', name, input });
    return deny(NOT_ALLOWED);
  };
}

// How an answered question stays in the reply.
function askSummary({ questions }, answer) {
  if (answer.text) {
    return [...questions.map((item) => item.question), `**${answer.text}**`].filter(Boolean).join('\n');
  }
  return questions
    .map((item, index) => [item.question, `**${answer.choices[index].join(', ')}**`])
    .flat().filter(Boolean).join('\n');
}

const NO_SESSION_RE =
  /no conversation|session.*(not found|does not exist)|no such session|could not find/i;

// `resumeId` continues that session; when null a brand-new one is started. The
// session id is persisted under `sessionKey` as soon as Claude names it, so a
// turn that is stopped or fails is still part of the conversation.
function runClaude(
  prompt,
  onEvent,
  sessionKey,
  signal,
  workdir,
  settings,
  onBackgroundTurn,
  onAsk,
) {
  const cwd = workdir || getDefaultWorkdir();
  const prior = getSession(sessionKey);
  const resumeId = prior && prior.id ? prior.id : null;
  let sessionId = resumeId;
  let loggedOut = false;
  // model / effort / permission for this scope.
  const sdkOptions = claudeSdkOptions(settings);

  const remember = (id) => {
    if (!id || id === sessionId) return;
    sessionId = id;
    if (sessionKey) setSession(sessionKey, { id });
  };
  const emitEvents = claudeEventEmitter(onEvent);
  const onMessage = (event) => {
    remember(event.session_id);
    if (event.type === 'assistant' && event.error === 'authentication_failed') loggedOut = true;
    emitEvents(event);
  };

  // Raised rather than returned, so it shows as a failed turn and not as what
  // Claude answered.
  const fail = (reason) => {
    const error = String(reason || '').trim();
    // Resume can fail if the CLI removed an old session. Drop it and retry.
    if (resumeId && NO_SESSION_RE.test(error)) {
      if (sessionKey) clearSession(sessionKey);
      return { __retry: true };
    }
    if (loggedOut || isAuthError(error)) return { __authError: true };
    throw new Error(error || 'Claude stopped without saying why.');
  };

  const run = claudePool
    .send({
      key: sessionKey || `claude:${cwd}`,
      prompt: String(prompt),
      cwd,
      sdkOptions,
      resumeId,
      executablePath: claudeExecutablePath(),
      signal,
      onMessage,
      canUseTool: claudeToolGate(
        sdkOptions, onAsk, (id) => emit(onEvent, { type: 'permission', id }),
      ),
      onBackgroundTurn: onBackgroundTurn
        ? ({ notices, interrupt, asked }) =>
            claudeBackgroundTurn(onBackgroundTurn, notices, interrupt, asked)
        : null,
    })
    .then(
      ({ result, sessionId: resolvedId, stderr, context }) => {
        remember(resolvedId);
        if (context) emit(onEvent, { type: 'context', ...context });
        const text = claudeResultText(result);
        if (result.is_error) return fail(text || stderr);
        return text || '(claude produced no output)';
      },
      (err) => {
        if (err && err.code === 'AGENT_CANCELLED') throw new AgentCancelledError();
        return fail([err.message, errorLines(err.stderr)].filter(Boolean).join('\n'));
      },
    );

  return finishRun(run, {
    agentKey: 'claude',
    onEvent,
    retry: () =>
      runClaude(
        prompt,
        onEvent,
        sessionKey,
        signal,
        workdir,
        settings,
        onBackgroundTurn,
        onAsk,
      ),
  });
}

// What a chat's live session still runs in the background. The other agents
// report no such list.
function agentTasks(agentKey, sessionKey) {
  if (agentKey !== 'claude') return [];
  return claudePool.tasks(sessionKey).map((task) => ({
    id: task.task_id,
    description: oneLine(task.description || task.task_type || '', 160),
  }));
}

function stopAgentTask(agentKey, sessionKey, taskId) {
  return agentKey === 'claude' ? claudePool.stopTask(sessionKey, taskId) : Promise.resolve(false);
}

// Adds a message to the turn a chat is running.
function steerAgent(agentKey, sessionKey, text) {
  if (agentKey === 'codex') return codexPool.steer(sessionKey, text);
  return agentKey === 'claude' && claudePool.steer(sessionKey, text, quote(text));
}

// Labels for the app-server's thread items (`item/completed`).
function codexItemLabel(item) {
  const type = item.type;
  if (type === 'commandExecution') {
    const command = Array.isArray(item.command)
      ? item.command.join(' ')
      : item.command || '';
    return `Command: ${oneLine(command, 80)}`;
  }
  if (type === 'fileChange') {
    return 'File change';
  }
  if (type === 'agentMessage') {
    return `Codex: ${oneLine(item.text || '')}`;
  }
  if (type === 'reasoning') return null;
  if (type === 'mcpToolCall') {
    return `MCP: ${oneLine(item.tool || item.name || '', 60)}`;
  }
  if (type === 'webSearch') {
    return `Search: ${oneLine(item.query || '', 60)}`;
  }
  return null;
}

// codex runs as a persistent app-server thread (see codex-session-pool.js):
// one process hosts every chat, `turn/start` carries a turn, and the reply
// arrives as `item/agentMessage/delta` notifications. Every setting except the
// sandbox applies per turn, so only a sandbox change reopens the thread — and
// that still resumes the same conversation.
// Settle a codex or ACP pool turn. The streamed text is the reply, and only a
// turn that produced one saves its session id for the next turn to resume.
function settlePoolTurn(sent, { agentKey, sessionKey, onEvent, text, afterTurn }) {
  const noOutput = `(${agentKey} produced no output)`;
  const run = sent.then(
    async ({ result, sessionId, startedNew, stderr }) => {
      if (startedNew) {
        emit(onEvent, 'The old session is no longer valid. Started a new one.');
      }
      const reply = text().trim();
      if (reply) {
        if (sessionId) setSession(sessionKey, { id: sessionId });
        if (afterTurn) await afterTurn(sessionId);
        return reply;
      }
      if (result.stopReason === 'timeout') return result.message;
      if (isAuthError(stderr)) return { __authError: true };
      return errorLines(stderr) || noOutput;
    },
    (err) => {
      if (err && err.code === 'AGENT_CANCELLED') throw new AgentCancelledError();
      const message = (err && err.message) || '';
      const stderr = (err && err.stderr) || '';
      if (isAuthError(message) || isAuthError(stderr)) {
        return { __authError: true };
      }
      return (
        [message, errorLines(stderr)].filter(Boolean).join('\n').trim() ||
        noOutput
      );
    },
  );
  return finishRun(run, { agentKey, onEvent });
}

function codexEventEmitter(onEvent) {
  // Accumulate the streamed text so a single-message turn has an authoritative
  // result; multi-message turns are rebuilt from segments by agent-turn.
  let finalText = '';
  let currentItemId = null;
  const itemTexts = new Map();

  const pushText = (itemId, text) => {
    if (!text) return;
    if (currentItemId !== null && itemId !== currentItemId) {
      emit(onEvent, { type: 'segment' });
    }
    currentItemId = itemId;
    itemTexts.set(itemId, (itemTexts.get(itemId) || '') + text);
    finalText += text;
    emit(onEvent, { type: 'delta', text });
  };

  const onMessage = (event) => {
    if (event.type === 'context') {
      emit(onEvent, event);
      return;
    }
    if (event.type === 'delta') {
      pushText(event.itemId, event.text);
      return;
    }
    if (event.type === 'note') {
      // A steer accepted by Codex gets its own segment in the shared reply.
      pushText(event, quote(event.text));
      return;
    }
    const item = event.item || {};
    if (item.type === 'agentMessage' && typeof item.text === 'string') {
      // Async agent messages have no deltas; ordinary completed items repeat
      // their streamed text, so emit only a missing suffix.
      const streamed = itemTexts.get(item.id) || '';
      if (item.text.startsWith(streamed)) pushText(item.id, item.text.slice(streamed.length));
      return;
    }
    const label = codexItemLabel(item);
    if (label) emit(onEvent, label);
  };
  return { onMessage, text: () => finalText };
}

function runCodex(prompt, onEvent, sessionKey, signal, workdir, settings, onBackgroundTurn) {
  const cwd = workdir || getDefaultWorkdir();
  const prior = getSession(sessionKey);
  const resumeId = (prior && prior.id) || null;
  const options = codexSessionOptions(settings);
  const events = codexEventEmitter(onEvent);

  // Relay pins approvals off on every tier, so this is only a backstop against
  // a turn hanging on a prompt nobody can answer.
  const onPermission = ({ title }) => {
    if (options.approve) return true;
    emit(onEvent, `Blocked (needs approval): ${oneLine(title, 60)}`);
    return false;
  };

  const run = codexPool.send({
    key: sessionKey || `codex:${cwd}`,
    prompt: String(prompt),
    cwd,
    resumeId,
    // Only the sandbox is fixed when a thread is opened.
    fixedKey: options.sandbox,
    ...options,
    signal,
    onMessage: events.onMessage,
    onPermission,
    onBackgroundTurn: onBackgroundTurn
      ? ({ interrupt }) => {
          const background = backgroundTurn(
            onBackgroundTurn, ['Codex continued on its own.'], interrupt,
          );
          const emitter = codexEventEmitter(background.onEvent);
          return {
            onMessage: emitter.onMessage,
            finish: () => background.finish(emitter.text()),
            fail: background.fail,
          };
        }
      : null,
  });
  return settlePoolTurn(run, {
    agentKey: 'codex',
    sessionKey,
    onEvent,
    text: events.text,
  });
}

// Agents log freely to stderr, so when a turn produced no text at all the tail
// is the only clue — but routine INFO chatter is not an error message, and
// dumping it as the assistant's reply would be worse than saying nothing.
function errorLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => /error|fatal|critical|traceback|exception/i.test(line))
    .slice(-5)
    .join('\n')
    .trim();
}

// opencode, hermes, agy, and cursor run as persistent ACP sessions (see
// acp-session-pool.js): one process hosts every chat, `session/prompt` carries
// a turn, and the reply arrives as `agent_message_chunk` updates — real
// token-level streaming, where the old per-turn CLI paths could stream whole
// JSON lines at best (hermes could not stream at all). A new messageId inside
// one turn marks a follow-up message (segment).
const AFTER_TOOL = Symbol('after tool call');

function acpEventEmitter(onEvent) {
  // Accumulate the streamed text so a single-message turn has an authoritative
  // result; multi-message turns are rebuilt from segments by agent-turn.
  let finalText = '';
  let currentMsgId = null;
  let hasContext = false;
  let thinking = false;

  const pushText = (text) => {
    if (!text) return;
    finalText += text;
    emit(onEvent, { type: 'delta', text });
  };

  const onMessage = (update) => {
    // Reasoning text stays hidden, but a model can think for 20s+ between
    // replies (Cursor's Grok), so each stretch of it shows one progress line.
    if (update.sessionUpdate === 'agent_thought_chunk') {
      if (!thinking) emit(onEvent, 'Thinking…');
      thinking = true;
      return;
    }
    if (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'tool_call') {
      thinking = false;
    }
    if (update.sessionUpdate === 'agent_message_chunk') {
      const msgId = update.messageId || 'msg';
      if (currentMsgId !== null && msgId !== currentMsgId) {
        emit(onEvent, { type: 'segment' });
      }
      currentMsgId = msgId;
      const content = update.content || {};
      if (content.type === 'text') pushText(content.text);
    } else if (update.sessionUpdate === 'tool_call') {
      // Text after a tool call is a new message, as with Claude and Codex, even
      // when the agent keeps one message id (or none) across the call.
      if (currentMsgId !== null) currentMsgId = AFTER_TOOL;
      emit(onEvent, `Tool: ${oneLine(update.title || update.kind || 'tool', 60)}`);
    } else if (update.sessionUpdate === 'usage_update') {
      hasContext = true;
      emit(onEvent, { type: 'context', used: update.used, size: update.size });
    }
  };

  return {
    onMessage,
    text: () => finalText,
    hasContext: () => hasContext,
  };
}

function acpBackgroundTurn(agentLabel, start, notices, interrupt) {
  const lines = (Array.isArray(notices) ? notices : [])
    .map((notice) =>
      oneLine((notice && (notice.summary || notice.status)) || notice || ''),
    )
    .filter(Boolean)
    .map((summary) => `Background task: ${summary}`);
  const background = backgroundTurn(
    start,
    lines.length ? lines : [`${agentLabel} continued on its own.`],
    interrupt,
  );
  const emitter = acpEventEmitter(background.onEvent);
  return {
    onMessage: emitter.onMessage,
    finish: () => background.finish(emitter.text().trim()),
    fail: background.fail,
  };
}

function runAcpAgent({
  agentKey,
  pool,
  prompt,
  onEvent,
  sessionKey,
  signal,
  workdir,
  settings,
  onBackgroundTurn,
}) {
  const cwd = workdir || getDefaultWorkdir();
  const prior = getSession(sessionKey);
  const resumeId = (prior && prior.id) || null;
  // model and mode are applied to the live session over the protocol; `approve`
  // decides how Relay answers the agent's approval requests.
  const { modelId, modeId, configOptions, approve } = acpSessionOptions(
    agentKey,
    settings,
  );
  const events = acpEventEmitter(onEvent);

  // Relay has no approval UI, so a permission request is answered from the
  // configured tier instead of being left to hang a turn nobody can unblock.
  // The answer is yes or no; the driver picks the option that says so.
  const onPermission = ({ title }) => {
    if (approve) return true;
    emit(onEvent, `Blocked (needs approval): ${oneLine(title, 60)}`);
    return false;
  };

  const run = pool.send({
    key: sessionKey || `${agentKey}:${cwd}`,
    prompt: String(prompt),
    cwd,
    resumeId,
    modelId,
    modeId,
    configOptions,
    signal,
    onMessage: events.onMessage,
    onPermission,
    onBackgroundTurn: onBackgroundTurn
      ? ({ notices, interrupt }) =>
          acpBackgroundTurn(
            (AGENTS[agentKey] && AGENTS[agentKey].label) || agentKey,
            onBackgroundTurn,
            notices,
            interrupt,
          )
      : null,
  });
  return settlePoolTurn(run, {
    agentKey,
    sessionKey,
    onEvent,
    text: events.text,
    afterTurn:
      agentKey === 'agy'
        ? async (sessionId) => {
            if (events.hasContext() || !sessionId) return;
            const ctx = await readAgyContext(sessionId);
            if (ctx) {
              emit(onEvent, {
                type: 'context',
                used: ctx.used,
                size: ctx.size,
              });
            }
          }
        : null,
  });
}

function runOpencode(
  prompt,
  onEvent,
  sessionKey,
  signal,
  workdir,
  settings,
  onBackgroundTurn,
) {
  return runAcpAgent({
    agentKey: 'opencode',
    pool: opencodePool,
    prompt,
    onEvent,
    sessionKey,
    signal,
    workdir,
    settings,
    onBackgroundTurn,
  });
}

function runHermes(
  prompt,
  onEvent,
  sessionKey,
  signal,
  workdir,
  settings,
  onBackgroundTurn,
) {
  return runAcpAgent({
    agentKey: 'hermes',
    pool: hermesPool,
    prompt,
    onEvent,
    sessionKey,
    signal,
    workdir,
    settings,
    onBackgroundTurn,
  });
}

async function runCursor(
  prompt,
  onEvent,
  sessionKey,
  signal,
  workdir,
  settings,
  onBackgroundTurn,
) {
  const poolKey = cursorPoolKey(settings);
  const previous = cursorScopes.get(sessionKey);
  if (previous !== undefined && previous !== poolKey) {
    await cursorPools.get(previous).forget(sessionKey);
  }
  cursorScopes.set(sessionKey, poolKey);
  return runAcpAgent({
    agentKey: 'cursor',
    pool: cursorPoolFor(poolKey),
    prompt,
    onEvent,
    sessionKey,
    signal,
    workdir,
    settings,
    onBackgroundTurn,
  });
}

function runAgy(
  prompt,
  onEvent,
  sessionKey,
  signal,
  workdir,
  settings,
  onBackgroundTurn,
) {
  return runAcpAgent({
    agentKey: 'agy',
    pool: agyPool,
    prompt,
    onEvent,
    sessionKey,
    signal,
    workdir,
    settings,
    onBackgroundTurn,
  });
}

const AGENTS = {
  claude: {
    key: 'claude',
    label: 'Claude Code',
    description: 'Anthropic Claude Code CLI',
    run: runClaude,
  },
  codex: {
    key: 'codex',
    label: 'Codex',
    description: 'OpenAI Codex CLI',
    run: runCodex,
  },
  cursor: {
    key: 'cursor',
    label: 'Cursor',
    description: 'Cursor CLI',
    run: runCursor,
    bin: 'agent',
  },
  opencode: {
    key: 'opencode',
    label: 'OpenCode',
    description: 'OpenCode CLI',
    run: runOpencode,
    bin: 'opencode',
  },
  agy: {
    key: 'agy',
    label: 'Antigravity',
    description: 'Antigravity CLI',
    run: runAgy,
  },
  hermes: {
    key: 'hermes',
    label: 'Hermes',
    description: 'Hermes CLI',
    run: runHermes,
    bin: 'hermes',
  },
};

const DEFAULT_AGENT = 'claude';

function listAgents() {
  return Object.values(AGENTS).map(({ key, label, description }) => ({
    key,
    label,
    description,
  }));
}

function getAgent(key) {
  return AGENTS[key] || null;
}

async function runAgent(agentKey, prompt, onEvent, options = {}) {
  const agent = getAgent(agentKey);
  if (!agent) {
    throw new Error(`Unknown agent: ${agentKey}`);
  }
  const sessionKey = options.sessionKey || agent.key;
  // Stored scopes (a Swarm's work tree, a scheduled message) can predate an
  // isolated install; no agent process starts outside its workspace.
  assertInsideWorkspace(options.workdir || getDefaultWorkdir());
  return agent.run(
    prompt,
    onEvent,
    sessionKey,
    options.signal,
    options.workdir,
    options.settings,
    options.onBackgroundTurn,
    options.onAsk,
  );
}

module.exports = {
  AGENTS,
  AgentCancelledError,
  AgentAuthError,
  DEFAULT_AGENT,
  TIMEOUT_MS,
  listAgents,
  getAgent,
  runAgent,
  agentCommands,
  agentTasks,
  stopAgentTask,
  steerAgent,
  purgeSession,
  refreshAgentModels,
  shutdownPools,
  inspectCodexAccount,
  codexPool,
  onCodexAccountEvent(listener) { accountListener = listener; },
  claudeBackgroundTurn,
};
