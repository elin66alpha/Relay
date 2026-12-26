'use strict';

const { execFile } = require('child_process');
const os = require('os');
const express = require('express');

const {
  codexAccountCredential,
  isCodexReauthError,
} = require('../lib/agent-status');

function formatUptime(seconds) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return `${d}d ${h}h ${m}m ${s}s`;
}

module.exports = function createMetaRouter(ctx) {
  const {
    CLI,
    DEFAULT_AGENT,
    ENABLE_QUOTA_WATCH,
    HOST,
    MAX_DOWNLOAD_BYTES,
    MAX_UPLOAD_BYTES,
    PORT,
    PUBLIC_BASE_URL,
    TIMEOUT_MS,
    WEB_BUILD_DIR,
    activeRequests,
    agentCommands,
    agentRequiredError,
    backendVersion,
    bearerToken,
    browserManager,
    buildDiagnostics,
    clearModelDiscoveryCache,
    codexWorkspaces,
    describeAgent,
    deleteRevokedTokenById,
    eventClients,
    eventWorkdir,
    getAgent,
    getAgentStatuses,
    getDefaultWorkdir,
    workspaceRoot,
    getSettings,
    inspectCodexAccount,
    listAgents,
    listTokenSummaries,
    cliCommand = (bin, args) => ({ cmd: bin, args }),
    machineInfo,
    normalizeDeviceId,
    refreshAgentModels = () => Promise.resolve(),
    revokeTokenById,
    resolveAgentScope,
    runningScopes,
    scopeChains,
    setSettings,
    startBackendUpdate,
    terminalManager,
    workdirPresence,
  } = ctx;
  const router = express.Router();

  // Workspace metadata and upstream errors may contain account identifiers.
  // Only Relay's opaque keys, ordinal labels and action states go over HTTP.
  async function sendWorkspaces(res, read) {
    res.set('Cache-Control', 'no-store');
    try {
      return res.json(await read());
    } catch (err) {
      const errors = {
        CODEX_BUSY: [409, 'Codex is busy. Wait for running tasks to finish.'],
        CODEX_SPACE_LOGIN: [409, 'Sign in on the backend host to use this workspace.'],
        CODEX_SPACE_UNKNOWN: [400, 'Unknown Codex workspace.'],
        CODEX_SPACE_CHANGED: [409, 'Codex workspace changed. Refresh and try again.'],
      };
      const code = Object.hasOwn(errors, err.code) ? err.code : 'CODEX_SPACE_UNAVAILABLE';
      const [status, error] = errors[code] || [503, 'Could not read or switch Codex workspaces.'];
      return res.status(status).json({ code, error });
    }
  }

  router.get('/api/codex/workspaces', (_req, res) =>
    sendWorkspaces(res, () => codexWorkspaces.list()));
  router.post('/api/codex/workspaces/switch', (req, res) =>
    sendWorkspaces(res, () => codexWorkspaces.select(req.body.fromId, req.body.id)));

  function verifyCredentialsRequested(req) {
    const value = String(req.query.verifyCredentials || '').toLowerCase();
    return value === 'true' || value === '1';
  }

  async function currentAgentStatuses(verifyCredentials) {
    const statuses = getAgentStatuses(
      verifyCredentials ? { refresh: true } : undefined,
    );
    const codex = statuses.codex;
    if (
      !verifyCredentials ||
      !codex ||
      codex.installed !== true ||
      typeof inspectCodexAccount !== 'function'
    ) {
      return statuses;
    }

    try {
      const account = await inspectCodexAccount({ refreshToken: true });
      statuses.codex = codexAccountCredential(account, codex);
    } catch (err) {
      if (!isCodexReauthError(err)) throw err;
      statuses.codex = codexAccountCredential(
        { account: null, requiresOpenaiAuth: true },
        codex,
      );
    }
    return statuses;
  }

  router.get('/api/health', (_req, res) => {
    res.json({ ok: true, time: new Date().toISOString() });
  });

  function agentPayloads(statuses) {
    return listAgents().map((agent) => {
      const status = statuses[agent.key] || {};
      const installed = status.installed === true;
      const authed = status.authed === true;
      return {
        ...agent,
        installed,
        authed,
        authKind: status.authKind || 'unknown',
        // Antigravity may store its login in the host keyring. Hermes and
        // OpenCode also manage credentials that Relay cannot validate.
        usable:
          installed &&
          (authed || (agent.key === 'agy' && status.authed === null) ||
            agent.key === 'opencode' || agent.key === 'hermes'),
      };
    });
  }

  function sendCredentialVerificationError(res) {
    return res.status(503).json({
      error: 'Codex credential verification failed. Try again.',
    });
  }

  router.get('/api/agents', (req, res, next) => {
    const verifyCredentials = verifyCredentialsRequested(req);
    currentAgentStatuses(verifyCredentials).then(
      (statuses) =>
        res.json({
          defaultAgent: DEFAULT_AGENT,
          agents: agentPayloads(statuses),
        }),
      (err) =>
        verifyCredentials ? sendCredentialVerificationError(res) : next(err),
    );
  });

  // Run a CLI binary with fixed argv (no user-controlled tokens) and resolve with
  // its trimmed output. Used for `<cli> --version` and `<cli> update`.
  function runCliCommand(bin, args, timeoutMs) {
    return new Promise((resolve) => {
      const failed = (message) =>
        resolve({
          ok: false,
          code: 1,
          stdout: '',
          stderr: message,
          text: message,
          timedOut: false,
        });
      const command = cliCommand(bin, args);
      if (!command) return failed(`${bin} is not installed on this host.`);
      try {
        execFile(
          command.cmd,
          command.args,
          { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
          (err, stdout, stderr) => {
            const out = String(stdout || '').trim();
            const errOut = String(stderr || '').trim();
            resolve({
              ok: !err,
              code: err && typeof err.code === 'number' ? err.code : err ? 1 : 0,
              stdout: out,
              stderr: errOut,
              // A spawn failure prints nothing; its message is the reason.
              text: out || errOut || (err ? err.message : ''),
              timedOut: !!(err && err.killed),
            });
          },
        );
      } catch (err) {
        failed(err.message);
      }
    });
  }

  // The model and effort pages show the installed CLI version, so this ran a
  // subprocess every time one of them opened. The version only moves when the
  // binary is replaced, so remember it and re-run at most once a minute; the
  // updater below overwrites the entry with the version it just installed.
  const VERSION_TTL_MS = 60_000;
  const versionCache = new Map();

  async function cliVersion(agentKey) {
    const cli = CLI[agentKey];
    if (!cli) return '';
    const cached = versionCache.get(agentKey);
    if (cached && Date.now() - cached.at < VERSION_TTL_MS) return cached.version;
    const result = await runCliCommand(cli.bin, cli.versionArgs, 15000);
    // Versions print as e.g. "2.1.161 (Claude Code)" / "codex-cli 0.132.0".
    const version = result.ok ? result.text.split('\n')[0].trim() : '';
    versionCache.set(agentKey, { version, at: Date.now() });
    return version;
  }

  // Catalog of selectable model/effort/permission/fast/ultracode options for one agent. Model
  // and effort choices can be discovered from the installed CLI, so no workdir
  // is needed but the result may change after a CLI update.
  router.get('/api/agent-options', async (req, res) => {
    const agent = getAgent(String(req.query.agent || '').trim());
    if (!agent) {
      return res.status(400).json({ error: 'agent is required' });
    }
    if (agent.key === 'codex' && codexWorkspaces && getAgentStatuses().codex?.installed) {
      await codexWorkspaces.refreshCatalog();
    }
    // Other providers answer from cache and refresh in the background.
    refreshAgentModels(agent.key);
    return res.json({ ok: true, ...describeAgent(agent.key) });
  });

  // The slash commands an agent takes in the request's work directory; empty for
  // an agent that publishes none.
  router.get('/api/agent-commands', async (req, res) => {
    const scope = settingsScope(req, res, {
      agentFrom: 'query',
      sessionId: req.query.sessionId,
    });
    if (!scope) return undefined;
    try {
      const commands = await agentCommands(scope.agent.key, scope.workdir);
      return res.json({ ok: true, agent: scope.agent.key, commands });
    } catch (err) {
      return res.status(502).json({ error: `could not list the commands: ${err.message}` });
    }
  });

  // Settings belong to one chat session. A request without a sessionId (an
  // older client) addresses Main, whose scope key is the context key.
  function settingsScope(req, res, options) {
    const sessionId = String(options.sessionId || '').trim();
    return resolveAgentScope(req, res, {
      ...options,
      sessionId,
      requireSession: !!sessionId,
      agentError: agentRequiredError,
    });
  }

  // Current model/effort/permission/fast/ultracode selection for one session (shared by
  // every device viewing it).
  router.get('/api/agent-settings', (req, res) => {
    const scope = settingsScope(req, res, {
      agentFrom: 'query',
      sessionId: req.query.sessionId,
    });
    if (!scope) return;
    const { agent, workdir, contextKey, scopeKey } = scope;
    return res.json({
      ok: true,
      agent: agent.key,
      workdir,
      settings: getSettings(agent.key, scopeKey, contextKey),
    });
  });

  // Update the selection for a session. Body includes any supported string
  // group. Only provided groups change; invalid ids fall back to the agent
  // default.
  router.post('/api/agent-settings', (req, res) => {
    const body = req.body || {};
    const scope = settingsScope(req, res, {
      agentKey: body.agent,
      sessionId: body.sessionId,
    });
    if (!scope) return;
    const { agent, workdir, contextKey, scopeKey } = scope;
    const partial = {};
    for (const group of ['model', 'effort', 'permission', 'fast', 'ultracode']) {
      if (typeof body[group] === 'string') partial[group] = body[group];
    }
    const settings = setSettings(agent.key, scopeKey, partial, contextKey);
    return res.json({ ok: true, agent: agent.key, workdir, settings });
  });

  // Installed CLI version for the agent (for the model page's version label).
  router.get('/api/agent-version', async (req, res) => {
    const agent = getAgent(String(req.query.agent || '').trim());
    if (!agent) {
      return res.status(400).json({ error: 'agent is required' });
    }
    const version = await cliVersion(agent.key);
    return res.json({ ok: true, agent: agent.key, version });
  });

  // Update the agent's CLI binary so newly shipped models become selectable.
  // Runs `<cli> update` (fixed argv); returns the before/after version. Protected
  // by the same bearer-token middleware as every other /api/* route.
  router.post('/api/agent-update', async (req, res) => {
    const agent = getAgent(String((req.body || {}).agent || '').trim());
    if (!agent) {
      return res.status(400).json({ error: 'agent is required' });
    }
    const cli = CLI[agent.key];
    if (!cli) {
      return res.status(400).json({ error: `no updater for ${agent.key}` });
    }
    const before = await cliVersion(agent.key);
    const result = await runCliCommand(cli.bin, cli.updateArgs, 180000);
    clearModelDiscoveryCache(agent.key);
    await refreshAgentModels(agent.key, { force: true });
    if (agent.key === 'codex') await codexWorkspaces?.refreshCatalog(true);
    versionCache.delete(agent.key);
    const after = await cliVersion(agent.key);
    return res.json({
      ok: result.ok,
      agent: agent.key,
      before,
      after,
      changed: !!after && after !== before,
      timedOut: result.timedOut,
      output: result.text.slice(0, 4000),
    });
  });

  // Best-effort login state per agent so the app can warn before sending a
  // message. loggedIn is true/false when detectable from on-disk credentials,
  // or null when it cannot be determined without running the CLI.
  router.get('/api/auth/status', (req, res, next) => {
    const verifyCredentials = verifyCredentialsRequested(req);
    currentAgentStatuses(verifyCredentials).then(
      (statuses) =>
        res.json({
          agents: listAgents().map((agent) => ({
            key: agent.key,
            label: agent.label,
            loggedIn: statuses[agent.key]?.authed ?? null,
          })),
        }),
      (err) =>
        verifyCredentials ? sendCredentialVerificationError(res) : next(err),
    );
  });

  router.get('/api/tokens', (req, res) => {
    res.json({
      tokens: listTokenSummaries({ currentToken: bearerToken(req) }),
    });
  });

  router.post('/api/tokens/:id/revoke', (req, res) => {
    const id = String(req.params.id || '').trim();
    const revoked = revokeTokenById(id);
    if (!revoked) {
      return res.status(404).json({ error: 'token not found' });
    }
    terminalManager?.closeSession(revoked.id);
    browserManager?.closeSession(revoked.id);
    res.json({
      token: {
        id: revoked.id || '',
        label: revoked.label || '',
        createdAt: revoked.createdAt || '',
        revoked: true,
        revokedAt: revoked.revokedAt || '',
        current: String(revoked.token || '') === bearerToken(req),
      },
    });
  });

  router.post('/api/tokens/:id/delete', (req, res) => {
    const id = String(req.params.id || '').trim();
    const deleted = deleteRevokedTokenById(id);
    if (deleted === null) {
      return res.status(404).json({ error: 'token not found' });
    }
    if (deleted === false) {
      return res.status(409).json({
        error: 'token must be revoked before deletion',
        code: 'TOKEN_NOT_REVOKED',
      });
    }
    res.json({ ok: true, id: deleted.id || id });
  });

  router.get('/api/status', (req, res) => {
    res.json({
      ok: true,
      defaultAgent: DEFAULT_AGENT,
      workdir: eventWorkdir(req),
      defaultWorkdir: getDefaultWorkdir(),
      // Set on an isolated install: workdirs and the file API stay inside it.
      workspaceRoot: workspaceRoot || null,
      systemUptime: formatUptime(os.uptime()),
      processUptime: formatUptime(process.uptime()),
      agentTimeoutMs: TIMEOUT_MS,
      quotaWatch: ENABLE_QUOTA_WATCH,
      publicBaseUrl: PUBLIC_BASE_URL,
    });
  });

  // Hardware and live temperatures; the machine page polls this while open.
  router.get('/api/machine', async (req, res) => {
    res.json({ ...(await machineInfo()), version: backendVersion });
  });

  // Upgrades this backend to the latest release and restarts it. Takes no
  // input; the app watches `version` on /api/machine for the result.
  router.post('/api/backend-update', (req, res) => {
    try {
      startBackendUpdate();
    } catch (err) {
      if (!err.code) throw err;
      return res.status(409).json({ error: err.message, code: err.code });
    }
    return res.status(202).json({ ok: true, version: backendVersion });
  });

  router.get('/api/diagnostics', (req, res) => {
    const workdir = eventWorkdir(req);
    res.json(
      buildDiagnostics({
        workdir,
        defaultWorkdir: getDefaultWorkdir(),
        publicBaseUrl: PUBLIC_BASE_URL,
        host: HOST,
        port: PORT,
        quotaWatch: ENABLE_QUOTA_WATCH,
        agentTimeoutMs: TIMEOUT_MS,
        maxUploadBytes: MAX_UPLOAD_BYTES,
        maxDownloadBytes: MAX_DOWNLOAD_BYTES,
        webBuildDir: WEB_BUILD_DIR,
        agents: listAgents(),
        runtime: {
          sseClients: eventClients.size,
          activeRequests: activeRequests.size,
          runningScopes: runningScopes.size,
          queuedScopes: scopeChains.size,
        },
      }),
    );
  });

  router.get('/api/events', (req, res) => {
    const deviceId = normalizeDeviceId(req.get('x-device-id'));
    // Scope this subscription to the device's current work directory so it only
    // receives chat events for the conversation it is viewing. The client
    // reconnects with a new x-workdir header when the user switches paths.
    const workdir = eventWorkdir(req);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const client = { res, deviceId, workdir };
    eventClients.add(client);
    workdirPresence.set(workdir, (workdirPresence.get(workdir) || 0) + 1);
    res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, codexSpaceId: codexWorkspaces?.activeId() })}\n\n`);

    const heartbeat = setInterval(() => {
      res.write(`event: heartbeat\ndata: ${JSON.stringify({ at: new Date().toISOString() })}\n\n`);
    }, 30_000);

    req.on('close', () => {
      clearInterval(heartbeat);
      eventClients.delete(client);
      const remaining = (workdirPresence.get(workdir) || 1) - 1;
      if (remaining > 0) workdirPresence.set(workdir, remaining);
      else workdirPresence.delete(workdir);
    });
  });

  return router;
};
