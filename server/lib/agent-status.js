'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { AGENTS } = require('./agents');
const { commandExists, cursorAuthFile, agyAuthFile } = require('./cli-paths');
const { macKeychain } = require('./claude-credentials');

const STATUS_TTL_MS = 60 * 1000;
const statusCache = new Map();

const AUTH_KIND = {
  agy: 'oauth',
  claude: 'oauth',
  codex: 'oauth',
  hermes: 'apiKey',
  opencode: 'apiKeyOptional',
  cursor: 'oauth',
};

function readJson(fsModule, filePath) {
  try {
    return JSON.parse(fsModule.readFileSync(filePath, 'utf8'));
  } catch (_err) {
    return null;
  }
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// On macOS Claude Code keeps its OAuth login in the login Keychain instead of
// ~/.claude/.credentials.json; the lookup reads attributes only, never the token.
function macKeychainHasClaudeLogin() {
  return macKeychain.has();
}

function claudeCredential(fsModule, homeDir, platform, keychainHas) {
  const creds = readJson(
    fsModule,
    path.join(homeDir, '.claude', '.credentials.json'),
  );
  const oauth = (creds && creds.claudeAiOauth) || {};
  if (nonEmpty(oauth.accessToken) && nonEmpty(oauth.refreshToken)) {
    return { authed: true };
  }
  return { authed: platform === 'darwin' && keychainHas() };
}

function normalizedAuthMode(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[_-]/g, '');
}

function codexCredential(fsModule, homeDir, environment) {
  const home = environment.CODEX_HOME || path.join(homeDir, '.codex');
  const auth = readJson(fsModule, path.join(home, 'auth.json')) || {};
  const tokens = (auth && auth.tokens) || {};
  const mode = normalizedAuthMode(auth.auth_mode);
  const hasApiKey =
    nonEmpty(auth.OPENAI_API_KEY) || nonEmpty(environment.OPENAI_API_KEY);

  // `auth_mode` is authoritative when present. Keep a shape-based fallback for
  // older Codex versions, which wrote the same values without the discriminator.
  if (mode === 'apikey' || (!mode && hasApiKey)) {
    return {
      authed: hasApiKey,
      authKind: 'apiKey',
    };
  }
  if (mode.includes('bedrock')) {
    return { authed: true, authKind: 'hostManaged' };
  }
  const managedChatGpt = mode === 'chatgpt';
  return {
    authed: managedChatGpt
      ? nonEmpty(tokens.access_token) && nonEmpty(tokens.refresh_token)
      : nonEmpty(tokens.access_token),
    authKind: 'oauth',
  };
}

// Convert the non-secret part of Codex `account/read` into Relay's status
// vocabulary. Email, account ids and every credential value are intentionally
// discarded. `requiresOpenaiAuth` describes the provider, not login state: an
// account object is what proves configured auth, while false means the active
// provider can run without OpenAI credentials.
function codexAccountCredential(result, fallback = {}) {
  const account = result && typeof result.account === 'object' ? result.account : null;
  if (!account) {
    return {
      ...fallback,
      authed: result && result.requiresOpenaiAuth === false,
      authKind:
        result && result.requiresOpenaiAuth === false
          ? 'hostManaged'
          : fallback.authKind || 'oauth',
    };
  }

  const type = normalizedAuthMode(account.type);
  let authKind = 'hostManaged';
  if (type === 'apikey') authKind = 'apiKey';
  else if (type === 'chatgpt' || type === 'chatgptauthtokens') authKind = 'oauth';

  return {
    ...fallback,
    authed: true,
    authKind,
  };
}

function isCodexReauthError(err) {
  const text = `${(err && err.message) || ''} ${JSON.stringify(
    (err && err.data) || '',
  )}`;
  return /(?:refresh token.*(?:rejected|expired|invalid|revoked)|invalid_grant|not logged in|re-?authentication required|login required)/i.test(
    text,
  );
}

function hasApiKeyLikeValue(value, keyName = '') {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasApiKeyLikeValue(item, keyName));
  }
  if (typeof value === 'object') {
    return Object.entries(value).some(([key, child]) =>
      hasApiKeyLikeValue(child, key),
    );
  }
  if (!nonEmpty(value)) return false;
  return /(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|key)$/i.test(
    keyName,
  );
}

function hermesConfigAuthed(fsModule, homeDir) {
  let text;
  try {
    text = fsModule.readFileSync(
      path.join(homeDir, '.hermes', 'config.yaml'),
      'utf8',
    );
  } catch (_err) {
    return false;
  }
  const hasProvider = /^\s*provider\s*:\s*['"]?[^'"\s#][^#\n]*$/im.test(text);
  const hasKey =
    /^\s*(?:api[_-]?key|apiKey|key|token)\s*:\s*['"]?[^'"\s#][^#\n]*$/im.test(
      text,
    );
  return hasProvider && hasKey;
}

function hermesAuthed(fsModule, homeDir) {
  const auth = readJson(fsModule, path.join(homeDir, '.hermes', 'auth.json'));
  return hasApiKeyLikeValue(auth) || hermesConfigAuthed(fsModule, homeDir);
}

// The Cursor auth file (cli-paths.js) has no expiry field. A host
// CURSOR_API_KEY counts as logged in and is not returned.
function cursorCredential(fsModule, homeDir, environment, platform) {
  const auth =
    readJson(fsModule, cursorAuthFile(homeDir, environment, platform)) || {};
  if (nonEmpty(auth.accessToken) && nonEmpty(auth.refreshToken)) {
    return { authed: true, authKind: 'oauth' };
  }
  if (nonEmpty(environment.CURSOR_API_KEY)) {
    return { authed: true, authKind: 'apiKey' };
  }
  return { authed: false, authKind: 'oauth' };
}

// Login state only: supported CLIs refresh tokens, so token expiry is not a
// login deadline.
function agentCredential(agentKey, installed, fsModule, homeDir, environment, platform, keychainHas) {
  switch (agentKey) {
    case 'agy':
      if (!installed) return { authed: false };
      try {
        if (nonEmpty(fsModule.readFileSync(agyAuthFile(homeDir), 'utf8'))) {
          return { authed: true };
        }
      } catch (_err) { /* No token file: agy keeps it in the OS keyring. */ }
      // agy stores its token in the OS keyring when a D-Bus session exists and
      // only falls back to the file without one, so a missing file is not a
      // logout. A real logout surfaces as an auth error on the next turn.
      return { authed: null, authKind: 'hostManaged' };
    case 'claude':
      return claudeCredential(fsModule, homeDir, platform, keychainHas);
    case 'codex':
      return codexCredential(fsModule, homeDir, environment);
    case 'hermes':
      return { authed: hermesAuthed(fsModule, homeDir) };
    case 'opencode':
      return { authed: installed };
    case 'cursor':
      return cursorCredential(fsModule, homeDir, environment, platform);
    default:
      return { authed: false };
  }
}

function buildStatuses({ fsModule, homeDir, commandExistsFn, environment, platform, keychainHas }) {
  const statuses = {};
  for (const agent of Object.values(AGENTS)) {
    const installed = commandExistsFn(agent.bin || agent.key);
    const credential = agentCredential(
      agent.key,
      installed,
      fsModule,
      homeDir,
      environment,
      platform,
      keychainHas,
    );
    statuses[agent.key] = {
      installed,
      authed: credential.authed,
      authKind: credential.authKind || AUTH_KIND[agent.key] || 'unknown',
    };
  }
  return statuses;
}

function getAgentStatuses(options = {}) {
  const fsModule = options.fs || fs;
  const homeDir = options.homeDir || os.homedir();
  const environment = options.env || process.env;
  const platform = options.platform || process.platform;
  const commandExistsFn = options.commandExists || commandExists;
  const keychainHas = options.keychainHas || macKeychainHasClaudeLogin;
  const now = typeof options.now === 'function' ? options.now() : Date.now();
  const useCache = options.cache !== false;
  const cacheKey = homeDir;
  if (useCache && options.refresh !== true) {
    const cached = statusCache.get(cacheKey);
    if (cached && now - cached.at < STATUS_TTL_MS) {
      return cached.value;
    }
  }
  const value = buildStatuses({
    fsModule,
    homeDir,
    commandExistsFn,
    environment,
    platform,
    keychainHas,
  });
  if (useCache) statusCache.set(cacheKey, { value, at: now });
  return value;
}

function clearAgentStatusCache() {
  statusCache.clear();
}

module.exports = {
  getAgentStatuses,
  clearAgentStatusCache,
  codexAccountCredential,
  isCodexReauthError,
};
