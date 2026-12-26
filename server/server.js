'use strict';

// dotenv 17+ logs every load unless told to be quiet.
require('dotenv').config({ quiet: true });
// Before anything spawns an agent: see dropLoginSessionEnv.
require('./lib/cli-paths').dropLoginSessionEnv(process.env);

const fs = require('fs');
const path = require('path');
const express = require('express');
const compression = require('compression');
const rateLimit = require('express-rate-limit');

const {
  DEFAULT_AGENT,
  TIMEOUT_MS,
  getAgent,
  listAgents,
  runAgent,
  purgeSession,
  shutdownPools,
  inspectCodexAccount,
  codexPool,
  onCodexAccountEvent,
  refreshAgentModels,
  agentCommands,
  agentTasks,
  stopAgentTask,
  steerAgent,
} = require('./lib/agents');
const {
  WorkdirError,
  resolveWorkdir,
  getDefaultWorkdir,
  resolveRequestWorkdir,
  decodeWorkdirHeader,
  validateWorkdir,
  getWorkspaceRoot,
  assertInsideWorkspace,
  ensureWorkdirExists,
} = require('./lib/workdir');
const {
  createAbsoluteDirectory,
  listAbsoluteDirectory,
  prepareDownload,
  prepareDownloadAbsolute,
  resolveUploadTarget,
  resolveAbsoluteUploadTarget,
  safeDownloadName,
  sendDirectoryZip,
  sendFilesystemError,
  streamUploadToFile,
  uploadedEntry,
} = require('./lib/filesystem');
const {
  deleteRevokedTokenById,
  hasConfiguredToken,
  isTokenIdAllowed,
  isTokenAllowed,
  listTokenSummaries,
  markTokenUsed,
  revokeTokenById,
  tokenRecordForToken,
} = require('./lib/tokens');
const { createTerminalManager } = require('./lib/terminal-manager');
const { createBrowserManager } = require('./lib/browser-manager');
const {
  buildUsageReport, configureCodexUsage, resetCodexUsage, invalidateUsageCache,
} = require('./lib/usage');
const { createCodexWorkspaces } = require('./lib/codex-workspaces');
const { describeAgent, CLI } = require('./lib/agent-options');
const { getSettings, setSettings, deleteSettings } = require('./lib/agent-settings');
const { recordContextWindow, contextWindowFor } = require('./lib/context-windows');
const push = require('./lib/push');
const fcm = require('./lib/fcm');
const { notifyAll } = require('./lib/notify');
const { createQuotaWatch } = require('./lib/quota-watch');
const {
  startClaudeQuotaKeepalive,
  startCodexQuotaKeepalive,
} = require('./lib/quota-keepalive');
const { buildDiagnostics } = require('./lib/diagnostics');
const { machineInfo } = require('./lib/machine-info');
const { backendVersion, startBackendUpdate } = require('./lib/self-update');
const { getAgentStatuses, clearAgentStatusCache } = require('./lib/agent-status');
const { clearModelDiscoveryCache, setCodexCatalog } = require('./lib/model-discovery');
const { cliCommand } = require('./lib/cli-paths');
const {
  nextGroupName,
  listGroups,
  listAllGroups,
  getGroup,
  findGroup,
  createGroup,
  setGroupMembers,
  setGroupWorkdir,
  touchGroup,
  deleteGroup,
} = require('./lib/groups');
const { createPeerClient } = require('./lib/peer-client');
const {
  readHistory,
  upsertHistoryMessage,
  updateHistoryMessage,
  finalizeStaleStreamingHistory,
  finalizeAllStaleStreamingHistory,
  flushHistory,
  clearHistory,
  recentWorkdirs,
  searchHistory,
  markdownForConversation,
} = require('./lib/history');
const {
  MAIN_SESSION_ID,
  MAX_SESSIONS,
  MAX_SWARM_SESSIONS,
  SCOPE_SEPARATOR,
  isSwarmSession,
  listChatSessions,
  resolveChatSession,
  createChatSession,
  setActiveChatSession,
  touchChatSession,
  deleteChatSession,
  renameChatSession,
  sessionContextKeyFor: baseContextKey,
  sessionScopeKey,
} = require('./lib/chat-sessions');
const { alwaysOnSessions } = require('./lib/always-on-sessions');
const {
  agentPayload,
  createBackgroundTurnHandler,
  createChatResponder,
  createNoopResponder,
  createTaskCompletionNotifier,
  runAgentTurn,
  sessionPayload,
} = require('./lib/agent-turn');
const {
  cancelQuotaSchedule,
  createQuotaSchedule,
  createQuotaScheduleRunner,
  listQuotaSchedules,
  reconcileRunningSchedules,
} = require('./lib/quota-schedules');
const createFsRouter = require('./routes/fs');
const createChatRouter = require('./routes/chat');
const createSessionsRouter = require('./routes/sessions');
const createQuotaRouter = require('./routes/quota');
const createPushRouter = require('./routes/push');
const createMetaRouter = require('./routes/meta');
const createGroupRouter = require('./routes/group');
const createTerminalRouter = require('./routes/terminal');
const createBrowserRouter = require('./routes/browser');

// An isolated install confines workdirs, the file API and agent tiers to this
// directory (see lib/workdir.js). A value that is not absolute stops startup.
const WORKSPACE_ROOT = getWorkspaceRoot();
if (WORKSPACE_ROOT) ensureWorkdirExists(WORKSPACE_ROOT);
// Workspaces used before the install was isolated stay in history; list only
// the ones a device can still switch to.
function reachableRecentWorkdirs(limit) {
  const dirs = recentWorkdirs(limit);
  if (!WORKSPACE_ROOT) return dirs;
  return dirs.filter((dir) => {
    try {
      assertInsideWorkspace(dir);
      return true;
    } catch (_err) {
      return false;
    }
  });
}

const PORT = parseInt(process.env.PORT || '8787', 10);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const ENABLE_QUOTA_WATCH = process.env.ENABLE_QUOTA_WATCH !== 'false';
const ENABLE_CLAUDE_KEEPALIVE = process.env.ENABLE_CLAUDE_KEEPALIVE !== 'false';
const ENABLE_CODEX_KEEPALIVE = process.env.ENABLE_CODEX_KEEPALIVE !== 'false';
const WEB_BUILD_DIR = path.join(__dirname, '..', 'app', 'shell', 'build', 'web');
// Setup writes RELAY_SERVE_WEB=0 when the host is installed without the Web client.
const SERVE_WEB =
  process.env.RELAY_SERVE_WEB !== '0' && fs.existsSync(path.join(WEB_BUILD_DIR, 'index.html'));
// Hard cap on a single download (file, or the uncompressed total behind a zip).
// Public tunnels can relay slowly or enforce throughput limits, so we refuse
// oversized downloads up front instead of letting the user wait on a transfer
// that will stall. Override with DOWNLOAD_MAX_BYTES if your network allows more.
const MAX_DOWNLOAD_BYTES = parseInt(
  process.env.DOWNLOAD_MAX_BYTES || String(300 * 1024 * 1024),
  10,
);
// Cap a single uploaded file. Some tunnels limit request bodies, so we refuse
// oversized uploads (the app also pre-checks before sending).
const MAX_UPLOAD_BYTES = parseInt(
  process.env.UPLOAD_MAX_BYTES || String(100 * 1024 * 1024),
  10,
);
// Cap a single chat prompt before it enters an SDK or JSON-RPC session. Swarm
// prompt construction uses the same budget so an accumulated transcript cannot
// grow without bound. Override with PROMPT_MAX_BYTES.
const MAX_PROMPT_BYTES = parseInt(
  process.env.PROMPT_MAX_BYTES || String(100 * 1024),
  10,
);
// CORS origin allowed to call the API from a browser. The bearer token is the
// real gate (browsers never attach it automatically), but narrowing this to the
// app's own origin (e.g. the PUBLIC_BASE_URL host) shrinks the surface further.
const CORS_ALLOW_ORIGIN = String(process.env.CORS_ALLOW_ORIGIN || '*').trim() || '*';

const app = express();
const terminalManager = createTerminalManager({
  isTokenActive: isTokenIdAllowed,
});
const browserManager = createBrowserManager({
  isTokenActive: isTokenIdAllowed,
});
// cloudflared connects from localhost and forwards the real client IP in
// X-Forwarded-For. Trusting only loopback makes req.ip the real client behind a
// tunnel, while a direct-mode (0.0.0.0) attacker — whose socket is NOT loopback —
// cannot spoof the header, so rate limiting keys on a genuine per-client address.
app.set('trust proxy', 'loopback');

// Long-lived (SSE) and large-transfer endpoints: a single chat turn streams for
// up to AGENT_TIMEOUT_MS and uploads/downloads move hundreds of MB, so counting
// them as ordinary requests would throttle normal use. They still require auth.
function isStreamingApiPath(req) {
  // Path is relative to the '/api' mount point.
  switch (req.path) {
    case '/events':
    case '/chat':
    case '/group/chat':
    case '/fs/download':
    case '/fs/upload':
      return true;
    default:
      return false;
  }
}

// DoS guard for the authenticated API surface. Generous (the app polls status and
// can chat briskly); the real access gate is the bearer token. Keyed per client IP.
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 600,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: isStreamingApiPath,
  message: { error: 'too many requests, slow down', code: 'RATE_LIMITED' },
});

// Brute-force guard for the bearer token. Invoked only on an auth failure (see
// requireAuth), so it counts wrong-token attempts per IP and never throttles
// successful, possibly long-lived, traffic. A wrong token is rejected before it
// reaches any handler, so these requests are always short.
const authFailureLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 15,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'too many failed attempts, slow down', code: 'AUTH_RATE_LIMITED' },
});

const eventClients = new Set();
// Live SSE connection count per workdir, so presence checks on the broadcast
// path are O(1) instead of scanning every connected client.
const workdirPresence = new Map();
const activeRequests = new Map();
// Scopes currently executing an agent turn, keyed by `workdir\0agentKey[\0sessionId]`.
const runningScopes = new Set();
// Per-scope serial execution chains. A new message on a busy scope waits for the
// in-flight turn (one conversation's live agent session runs one turn at a
// time), then runs automatically. Maps scopeKey -> tail Promise.
const scopeChains = new Map();
let quotaWatch;
let codexKeepalive;
let codexMutations = 0;
const codexWorkspaces = createCodexWorkspaces({
  pool: codexPool,
  setCatalog: setCodexCatalog,
  busy: () => codexMutations > 0 || [...activeRequests.values()].some((run) =>
    run.agent?.key === 'codex' || run.usesCodex) ||
    [...scopeChains.keys()].some((key) => key.split(SCOPE_SEPARATOR)[1] === codexWorkspaces.agentKey()),
  onChange(activeId) {
    for (const entry of alwaysOnSessions.list()) {
      if (entry.agentKey === 'codex') alwaysOnSessions.remove(entry.key);
    }
    clearAgentStatusCache();
    resetCodexUsage();
    if (quotaWatch) quotaWatch.reset('codex');
    codexKeepalive?.restart();
    sendEvent('codex_workspace_changed', { activeId });
  },
});
configureCodexUsage({
  readRateLimits: () => codexPool.callDriver('readRateLimits'),
  refreshAccount: () => inspectCodexAccount({ refreshToken: true }),
  isSwitching: codexWorkspaces.isSwitching,
});
onCodexAccountEvent((method) => {
  if (method === 'account/rateLimits/updated') invalidateUsageCache('codex');
  else if (!codexWorkspaces.isSwitching() && codexWorkspaces.activeId()) {
    codexWorkspaces.list().catch(() => {});
  }
});

function sessionContextKeyFor(agentKey, workdir) {
  return baseContextKey(agentKey === 'codex' ? codexWorkspaces.agentKey() : agentKey, workdir);
}

function scopeKeyFor(agentKey, workdir, sessionId) {
  return sessionScopeKey(sessionContextKeyFor(agentKey, workdir), sessionId);
}

// Compress responses before they cross the tunnel. The JavaScript and CanvasKit
// bundles dominate first-load bytes, so compression materially reduces startup
// time. `compressible` does not flag application/wasm, so allow it explicitly.
// Streaming/SSE responses set
// `Cache-Control: no-transform`, which compression honors by skipping them.
app.use(
  compression({
    filter(req, res) {
      const type = String(res.getHeader('Content-Type') || '');
      if (/application\/wasm/i.test(type)) return true;
      return compression.filter(req, res);
    },
  }),
);

app.use(express.json({ limit: '16mb' }));
// Express 5 leaves req.body undefined when no JSON body was parsed; routes read
// fields from it directly, as they could under Express 4.
app.use((req, _res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', CORS_ALLOW_ORIGIN);
  if (CORS_ALLOW_ORIGIN !== '*') res.setHeader('Vary', 'Origin');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Device-Id, X-Device-Name, X-Workdir, X-Codex-Space',
  );
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});

function requireAuth(req, res, next) {
  if (!hasConfiguredToken()) {
    return res.status(503).json({
      error: 'no app token is configured',
      code: 'TOKEN_NOT_CONFIGURED',
    });
  }
  const token = bearerToken(req);
  if (!isTokenAllowed(token)) {
    // Count the failure per IP; once over the limit the limiter answers 429
    // itself, otherwise we fall through to the normal 401.
    return authFailureLimiter(req, res, () => {
      res.status(401).json({ error: 'unauthorized' });
    });
  }
  markTokenUsed(token, {
    deviceId: normalizeDeviceId(req.get('x-device-id')),
    deviceName: req.get('x-device-name'),
  });
  return next();
}

app.use('/api', apiLimiter);
app.use('/api', requireAuth);
app.use('/api', (req, res, next) => {
  if (req.method !== 'POST') return next();
  const body = req.body || {};
  const touchesCodex = [body.agent, body.agentKey, body.sourceKey]
    .some((key) => String(key || '').trim() === 'codex') ||
    (req.path === '/quota-schedules' && body.replaceExisting === true) ||
    (req.path === '/session/clear' && !String(body.agent || '').trim()) ||
    (req.path.startsWith('/group') && ((Array.isArray(body.members) && body.members.includes('codex')) ||
      findGroup(String(body.groupId || ''))?.group.members.includes('codex')));
  if (!touchesCodex) return next();
  const expected = req.get('x-codex-space');
  if (codexWorkspaces.isSwitching() || (expected && expected !== codexWorkspaces.activeId())) {
    return res.status(409).json({ code: 'CODEX_SPACE_CHANGED', error: 'Refresh the Codex workspace.' });
  }
  codexMutations++;
  res.once('close', () => { codexMutations--; });
  return next();
});

function bearerToken(req) {
  const header = String(req.get('authorization') || '');
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

// Warn loudly when the device token will travel in cleartext: PUBLIC_BASE_URL is
// http:// (no TLS) to a routable host. An https:// URL (reverse proxy or a
// Cloudflare Tunnel) terminates TLS and is fine; localhost is irrelevant. A
// private/LAN address still leaks the token, but only to the local network; a
// public address exposes it to anyone on the internet path.
function warnIfPlaintextTokenExposure() {
  if (!PUBLIC_BASE_URL) return;
  let url;
  try {
    url = new URL(PUBLIC_BASE_URL);
  } catch (_err) {
    return;
  }
  if (url.protocol !== 'http:') return;
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return;
  const isPrivate =
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^169\.254\./.test(host) ||
    // 100.64.0.0/10: Tailscale tailnet addresses (also carrier-grade NAT).
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    host.endsWith('.local');
  console.warn('');
  console.warn('  ============================================================');
  console.warn('  ⚠  SECURITY WARNING: PUBLIC_BASE_URL uses http:// (no TLS).');
  if (isPrivate) {
    console.warn(`     Your device token is sent UNENCRYPTED to ${host}.`);
    console.warn('     This is a private/LAN address, so exposure is limited to your');
    console.warn('     local network — but anyone who can sniff that network can steal');
    console.warn('     the token and take FULL CONTROL of this machine.');
  } else {
    console.warn(`     Your device token rides NAKED over the public internet to ${host}.`);
    console.warn('     ANYONE on the network path can read it and take FULL CONTROL of');
    console.warn('     this machine (run agents, read/write any file).');
  }
  console.warn('     Fix: put TLS in front (nginx/Caddy) and use an https:// URL,');
  console.warn('     or switch to a Cloudflare Tunnel (re-run setup, pick mode 2/3).');
  console.warn('  ============================================================');
  console.warn('');
}

function sendWorkdirError(res, err) {
  if (err instanceof WorkdirError) {
    return res.status(err.status || 400).json({
      error: err.message,
      code: err.code,
      dir: err.dir,
    });
  }
  return res.status(500).json({ error: err.message });
}

function sendEvent(type, payload) {
  const packet = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  const scopeWorkdir = payload && payload.scopeWorkdir;
  for (const client of eventClients) {
    // Scope events carry a scopeWorkdir and only reach devices currently in that
    // work directory, so a conversation is shared across same-path devices.
    // Events without a scopeWorkdir (such as quota_reset) reach everyone.
    if (scopeWorkdir && client.workdir !== scopeWorkdir) {
      continue;
    }
    client.res.write(packet);
  }
}

function hasPresence(scopeWorkdir) {
  if (!scopeWorkdir) return false;
  return (workdirPresence.get(scopeWorkdir) || 0) > 0;
}

function pushCategoriesFromBody(body) {
  const source =
    body &&
    body.categories &&
    typeof body.categories === 'object' &&
    !Array.isArray(body.categories)
      ? body.categories
      : body || {};
  return {
    quota: source.quota !== false,
    task: source.task !== false,
  };
}

function normalizeDeviceId(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (!/^[A-Za-z0-9._-]{8,128}$/.test(text)) return '';
  return text;
}

// The work directory for a request: the device's x-workdir header, or the
// default for a device that has not chosen one yet. The path is created if
// missing. Throws WorkdirError for an invalid header, handled by the caller.
function requestWorkdir(req) {
  return resolveRequestWorkdir(decodeWorkdirHeader(req.get('x-workdir')));
}

const agentRequiredError = () => ({ status: 400, body: { error: 'agent is required' } });

function agentRequiredOrUnknownError(agentKey) {
  return {
    status: 400,
    body: { error: agentKey ? `unknown agent: ${agentKey}` : 'agent is required' },
  };
}

function resolveAgentScope(req, res, options = {}) {
  const {
    agentFrom = 'params',
    agentKey,
    sessionId,
    workdir: resolvedWorkdir,
    requireSession = true,
    agentError = () => ({ status: 404, body: { error: 'unknown agent', code: 'UNKNOWN_AGENT' } }),
    beforeWorkdir,
  } = options;
  const agentValues =
    agentFrom === 'body' ? req.body : agentFrom === 'query' ? req.query : req.params;
  const key = String(agentKey === undefined ? agentValues && agentValues.agent : agentKey).trim();
  const agent = getAgent(key);
  if (!agent) {
    const { status, body } = agentError(key);
    res.status(status).json(body);
    return null;
  }
  if (key === 'codex') {
    const expected = req.get('x-codex-space');
    if (codexWorkspaces.isSwitching() || (expected && expected !== codexWorkspaces.activeId())) {
      res.status(409).json({ code: 'CODEX_SPACE_CHANGED', error: 'Refresh the Codex workspace.' });
      return null;
    }
  }
  if (typeof beforeWorkdir === 'function' && beforeWorkdir({ agent, agentKey: key }) === false) return null;
  let workdir = resolvedWorkdir;
  if (!workdir) {
    try {
      workdir = requestWorkdir(req);
    } catch (err) {
      sendWorkdirError(res, err);
      return null;
    }
  }
  const contextKey = sessionContextKeyFor(agent.key, workdir);
  if (!requireSession) {
    return { agent, workdir, contextKey, session: null, scopeKey: contextKey };
  }
  const requestedSessionId = String(
    sessionId === undefined ? req.query && req.query.sessionId : sessionId,
  ).trim();
  const session = resolveChatSession(contextKey, requestedSessionId);
  if (!session) {
    res.status(404).json({ error: 'session not found', code: 'SESSION_NOT_FOUND' });
    return null;
  }
  return {
    agent,
    workdir,
    contextKey,
    session,
    scopeKey: scopeKeyFor(agent.key, workdir, session.id),
  };
}

// Resolve a workdir for read-only contexts (SSE subscription, status) without
// creating it; fall back to the default if the header is missing or invalid.
function eventWorkdir(req) {
  const raw = decodeWorkdirHeader(req.get('x-workdir'));
  if (!raw) return getDefaultWorkdir();
  try {
    return resolveWorkdir(raw);
  } catch (_err) {
    return getDefaultWorkdir();
  }
}

// True when an agent turn is currently executing anywhere under this workdir.
function workdirBusy(workdir) {
  const prefix = `${workdir}${SCOPE_SEPARATOR}`;
  for (const key of runningScopes) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

// Run taskFn after any in-flight turn on the same scope completes, so turns on a
// shared conversation execute one at a time. The returned promise settles with
// taskFn's result/error; the chain itself never rejects so later turns proceed.
function enqueueScope(scopeKey, taskFn) {
  const prev = scopeChains.get(scopeKey) || Promise.resolve();
  const run = prev.then(() => taskFn());
  const tail = run.catch(() => {});
  scopeChains.set(scopeKey, tail);
  tail.then(() => {
    if (scopeChains.get(scopeKey) === tail) scopeChains.delete(scopeKey);
  });
  return run;
}

// Broadcast a chat event to every device currently in the same work directory
// (including the originator, which ignores its own requestId). This is what
// makes a message sent on one device appear on the others in real time.
function broadcastScope(
  type,
  { scopeWorkdir, agent, session, requestId, deviceId, ...rest },
) {
  sendEvent(type, {
    scopeWorkdir,
    deviceId,
    requestId,
    agent: agentPayload(agent),
    ...(session ? { session: sessionPayload(session) } : {}),
    createdAt: new Date().toISOString(),
    ...rest,
  });
}

function agentTurnDependencies() {
  return {
    broadcastScope,
    enqueueScope,
    getSettings,
    recordContextWindow,
    async runAgent(key, prompt, onEvent, options) {
      if (key === 'codex') await codexWorkspaces.verifyTurn(options.sessionKey, options.codexSpace);
      return runAgent(key, prompt, onEvent, options);
    },
    runningScopes,
    scopeChains,
    setSettings,
    touchChatSession,
    updateHistoryMessage,
    upsertHistoryMessage,
  };
}

const notifyTaskCompletion = createTaskCompletionNotifier({ hasPresence, notifyAll });
const backgroundTurnHandler = createBackgroundTurnHandler({
  activeRequests,
  agentTurnDependencies,
  notifyTaskCompletion,
  resolveChatSession,
  scopeKeyFor,
});
const processDueQuotaSchedules = createQuotaScheduleRunner({
  codexWorkspaces,
  agentTurnDependencies,
  backgroundTurnHandler,
  createNoopResponder,
  getAgent,
  resolveChatSession,
  runAgentTurn,
  scopeKeyFor,
  sendEvent,
  sessionContextKeyFor,
});

const routeContext = {
  codexWorkspaces,
  CLI,
  DEFAULT_AGENT,
  ENABLE_QUOTA_WATCH,
  HOST,
  MAIN_SESSION_ID,
  MAX_DOWNLOAD_BYTES,
  MAX_PROMPT_BYTES,
  MAX_SESSIONS,
  MAX_SWARM_SESSIONS,
  MAX_UPLOAD_BYTES,
  PORT,
  PUBLIC_BASE_URL,
  TIMEOUT_MS,
  WEB_BUILD_DIR,
  activeRequests,
  agentPayload,
  agentCommands,
  agentRequiredError,
  agentRequiredOrUnknownError,
  agentTasks,
  agentTurnDependencies,
  alwaysOnSessions,
  backendVersion,
  backgroundTurnHandler,
  bearerToken,
  browserManager,
  broadcastScope,
  buildDiagnostics,
  buildUsageReport,
  cancelQuotaSchedule,
  clearHistory,
  clearModelDiscoveryCache,
  createAbsoluteDirectory,
  createGroup,
  createPeerClient,
  deleteGroup,
  purgeSession,
  contextWindowFor,
  createChatResponder,
  createChatSession,
  createQuotaSchedule,
  deleteChatSession,
  deleteRevokedTokenById,
  deleteSettings,
  describeAgent,
  eventClients,
  eventWorkdir,
  fcm,
  finalizeStaleStreamingHistory,
  findGroup,
  getAgent,
  getAgentStatuses,
  getDefaultWorkdir,
  getGroup,
  getSettings,
  isSwarmSession,
  listAbsoluteDirectory,
  listAgents,
  listAllGroups,
  listChatSessions,
  listGroups,
  listQuotaSchedules,
  listTokenSummaries,
  cliCommand,
  machineInfo,
  markdownForConversation,
  nextGroupName,
  inspectCodexAccount,
  refreshAgentModels,
  normalizeDeviceId,
  notifyTaskCompletion,
  prepareDownload,
  prepareDownloadAbsolute,
  push,
  pushCategoriesFromBody,
  readHistory,
  recentWorkdirs: reachableRecentWorkdirs,
  workspaceRoot: WORKSPACE_ROOT,
  renameChatSession,
  requestWorkdir,
  resolveAbsoluteUploadTarget,
  resolveAgentScope,
  resolveChatSession,
  resolveUploadTarget,
  revokeTokenById,
  runAgentTurn,
  runningScopes,
  safeDownloadName,
  scopeChains,
  scopeKeyFor,
  searchHistory: (options) => searchHistory({ ...options, codexKey: codexWorkspaces.agentKey() }),
  sendDirectoryZip,
  sendEvent,
  sendFilesystemError,
  sendWorkdirError,
  sessionContextKeyFor,
  sessionPayload,
  setActiveChatSession,
  setGroupMembers,
  setGroupWorkdir,
  setSettings,
  startBackendUpdate,
  steerAgent,
  stopAgentTask,
  streamUploadToFile,
  terminalManager,
  touchChatSession,
  touchGroup,
  tokenRecordForToken,
  updateHistoryMessage,
  uploadedEntry,
  upsertHistoryMessage,
  validateWorkdir,
  workdirBusy,
  workdirPresence,
};

app.use(createMetaRouter(routeContext));
app.use(createPushRouter(routeContext));
app.use(createFsRouter(routeContext));
app.use(createChatRouter(routeContext));
app.use(createGroupRouter(routeContext));
app.use(createSessionsRouter(routeContext));
app.use(createQuotaRouter(routeContext));
app.use(createTerminalRouter(routeContext));
app.use(createBrowserRouter(routeContext));

if (SERVE_WEB) {
  app.use(express.static(WEB_BUILD_DIR, {
    etag: true,
    lastModified: true,
    setHeaders(res, filePath) {
      const rel = path.relative(WEB_BUILD_DIR, filePath);
      // CanvasKit is pinned to the Flutter engine revision and is effectively
      // immutable between SDK upgrades; cache the wasm hard so it downloads
      // once and is then served from the browser cache with no request at all.
      if (rel.split(path.sep)[0] === 'canvaskit') {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        return;
      }
      // Other files (index.html, *.js, assets) keep their filenames across builds,
      // so allow caching but always revalidate: a matching ETag returns a tiny 304
      // instead of re-sending the bytes. Never `no-store` — that re-downloaded the
      // whole Web bundle on every load, which can make startup very slow.
      res.setHeader('Cache-Control', 'no-cache');
    },
  }));
  // Express 5 needs a named wildcard; a bare '*' throws at registration.
  app.get('/{*splat}', (req, res) => {
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: 'not found' });
    }
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(path.join(WEB_BUILD_DIR, 'index.html'));
  });
}

function flushHistoryForShutdown() {
  try {
    flushHistory();
  } catch (err) {
    console.error(`Failed to flush chat history: ${err.message}`);
  }
}

function exitCodeForSignal(signal) {
  return signal === 'SIGINT' ? 130 : 143;
}

process.on('exit', flushHistoryForShutdown);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    server.close();
    terminalManager.closeAll();
    const browsersClosed = browserManager.closeAll();
    // Live agent sessions are children of this process; close them explicitly
    // so a restart never leaves orphaned CLI processes holding memory.
    // shutdownPools never rejects: each pool's failure is caught inside it.
    shutdownPools();
    flushHistoryForShutdown();
    await browsersClosed;
    process.exit(exitCodeForSignal(signal));
  });
}

const server = app.listen(PORT, HOST, () => {
  console.log(`Relay server listening on http://${HOST}:${PORT}`);
  // Warm the model-discovery cache off the request path. The first scan/spawn
  // per agent is synchronous, so priming it now keeps the first chat turn and
  // options fetch fast.
  setImmediate(() => {
    try {
      describeAgent('codex');
    } catch (_err) {
      // Best-effort; discovery falls back to the static catalog at call time.
    }
    for (const agent of ['claude', 'cursor', 'opencode', 'hermes', 'agy']) refreshAgentModels(agent);
  });
  if (PUBLIC_BASE_URL) {
    console.log(`public tunnel URL: ${PUBLIC_BASE_URL}`);
  }
  warnIfPlaintextTokenExposure();
  console.log(`default workdir: ${getDefaultWorkdir()}`);
  if (WORKSPACE_ROOT) console.log(`isolated workspace root: ${WORKSPACE_ROOT}`);
  const staleHistoryCount = finalizeAllStaleStreamingHistory();
  if (staleHistoryCount > 0) {
    flushHistory();
    console.log(`finalized ${staleHistoryCount} stale streaming history item(s)`);
  }
  if (SERVE_WEB) {
    console.log(`serving Flutter web from ${WEB_BUILD_DIR}`);
  }
  if (!hasConfiguredToken()) {
    console.warn('No app token is configured. Create a credential before exposing this server.');
  }
  try {
    const recovered = reconcileRunningSchedules();
    if (recovered > 0) {
      console.warn(`Marked ${recovered} interrupted scheduled message(s) as failed.`);
    }
  } catch (err) {
    console.error(`Failed to reconcile scheduled messages: ${err.message}`);
  }
  quotaWatch = ENABLE_QUOTA_WATCH && createQuotaWatch({
    name: 'app',
    onReset: async (message, info) => {
      sendEvent('quota_reset', {
        message,
        messageZh: info && info.messageZh,
        info,
        createdAt: new Date().toISOString(),
      });
      // Reach offline clients; SSE only covers open app sessions.
      notifyAll({
        message,
        messageZh: info && info.messageZh,
        category: 'quota',
        // Matches the tag an open client uses for the event-stream copy, so a
        // browser that shows both collapses them into one notification.
        tag: 'quota',
      });
      processDueQuotaSchedules(info).catch((err) => {
        console.error(`[quota:${info && info.key}] scheduled message runner failed: ${err.message}`);
      });
    },
  });
  // The keepalive loops also take the readings the reset watch compares; a
  // Claude usage read is free, so it can watch with the keepalive off. A Codex
  // read is itself a request, so its loop runs only with its keepalive on.
  const watch = (key) => quotaWatch && ((usage) => quotaWatch.observe(key, usage));
  if (ENABLE_CLAUDE_KEEPALIVE || quotaWatch) {
    startClaudeQuotaKeepalive({
      prime: ENABLE_CLAUDE_KEEPALIVE ? undefined : null,
      onUsage: watch('claude'),
    });
  }
  if (ENABLE_CODEX_KEEPALIVE) {
    codexKeepalive = startCodexQuotaKeepalive({ onUsage: watch('codex') });
  }
});
terminalManager.attachServer(server, browserManager.handleUpgrade);
