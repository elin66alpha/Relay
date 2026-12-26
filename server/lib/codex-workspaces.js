'use strict';

const { createHash, randomUUID } = require('crypto');
const path = require('path');
const { createJsonStore } = require('./json-store');

const SPACE_FILE = path.join(__dirname, '..', 'codex-workspaces.json');

function conflict(code) {
  return Object.assign(new Error('Codex workspace unavailable'), { code });
}

// Only managed workspaces of the *active* login are eligible. Never persist the
// upstream identifiers, or expose them, names, avatars or email to a device.
function activeLogin(result) {
  if (!result?.activeSessionId) return null;
  return result.sessions?.find((item) =>
    item.isActive && item.sessionId === result.activeSessionId,
  );
}

function fingerprint(login, accountId) {
  return createHash('sha256')
    .update(JSON.stringify([login.userId || login.sessionId, accountId]))
    .digest('hex');
}

function createCodexWorkspaces({
  pool, busy, onChange, setCatalog, file = SPACE_FILE,
}) {
  const store = createJsonStore(file, { defaultValue: { spaces: {} } });
  let state = store.load();
  let switching = false;
  let listing;
  let pendingChange;
  let catalogAt = 0;
  let catalogRequest;
  // A managed login may be replaced on the host with API-key/provider auth.
  // Keep those threads separate from every managed space, including Main.
  function loginFrom(result) {
    const login = activeLogin(result);
    if (login || !state.active || result?.activeSessionId !== null ||
        result.sessions?.length !== 0) return login;
    return { sessionId: 'unmanaged', selectedWorkspaceAccountId: 'unmanaged', workspaces: [] };
  }
  // Preserve Main and all existing session keys for the original space.
  const namespace = () => state.active === state.original ? '' : state.active;
  const agentKey = () => namespace() ? 'codex:' + namespace() : 'codex';

  function describe(login) {
    if (!login?.selectedWorkspaceAccountId) {
      return { activeId: null, spaces: [] };
    }
    const spaces = { ...state.spaces };
    const ensure = (accountId) => {
      const key = fingerprint(login, accountId);
      if (!spaces[key]) spaces[key] = { id: randomUUID(), number: Object.keys(spaces).length + 1 };
      return spaces[key];
    };
    const active = ensure(login.selectedWorkspaceAccountId).id;
    const rows = (login.workspaces || []).filter((item) => item.accountId).map((item) => ({
      ...ensure(item.accountId),
      kind: item.kind === 'personal' ? 'personal' : 'workspace',
      disabled: !!(item.isDeactivated || item.isFedrampCompliantWorkspace ||
        item.canAccessWithSession === false),
    }));
    const changed = !!state.active && active !== state.active;
    if (active !== state.active || Object.keys(spaces).length !== Object.keys(state.spaces).length) {
      state = store.save({ original: state.original || active, active, spaces });
    }
    if (changed) {
      catalogAt = 0;
      catalogRequest = null;
      setCatalog(null);
      if (switching) pendingChange = active;
      else onChange(active);
    }
    return { activeId: active, spaces: rows };
  }

  function refreshCatalog(force = false) {
    if (switching) return;
    if (!force && Date.now() - catalogAt < 60_000) return;
    if (!force && catalogRequest) return catalogRequest;
    const request = pool.callDriver('listModels').then((catalog) => {
      if (request !== catalogRequest) return;
      setCatalog(catalog);
      catalogAt = Date.now();
    }).catch(() => {
      // The CLI cache and bundled catalog still work on older hosts.
    }).finally(() => {
      if (request === catalogRequest) catalogRequest = null;
    });
    catalogRequest = request;
    return request;
  }

  async function read() {
    let login;
    try {
      login = loginFrom(await pool.callDriver('listSpaces', true));
    } catch (err) {
      if (err.rpcCode !== -32601 && !/unknown method|experimentalApi/i.test(err.message)) throw err;
    }
    return describe(login);
  }

  function list() {
    if (switching) return Promise.reject(conflict('CODEX_BUSY'));
    if (!listing) listing = read().finally(() => { listing = null; });
    return listing;
  }

  // The lock covers the whole host, including all workdirs, scheduled turns and
  // devices. Check for activity again after the asynchronous membership query.
  async function select(fromId, id) {
    if (switching || busy() || pool.hasWork()) throw conflict('CODEX_BUSY');
    switching = true;
    try {
      await listing;
      const login = loginFrom(await pool.callDriver('listSpaces', true));
      const before = describe(login);
      if (!before.activeId || before.activeId !== fromId) throw conflict('CODEX_SPACE_CHANGED');
      const target = login.workspaces.find((item) =>
        item.accountId && state.spaces[fingerprint(login, item.accountId)]?.id === id,
      );
      if (!target || !id) throw conflict('CODEX_SPACE_UNKNOWN');
      if (id === before.activeId) return before;
      if (target.isDeactivated || target.isFedrampCompliantWorkspace ||
          target.canAccessWithSession === false) throw conflict('CODEX_SPACE_LOGIN');
      if (busy() || pool.hasWork()) throw conflict('CODEX_BUSY');
      let result;
      try {
        result = await pool.callDriver('switchSpace', {
          sessionId: login.sessionId, accountId: target.accountId,
        });
      } catch (err) {
        // A timeout or a failed rollback does not prove which workspace is active.
        await pool.callDriver('listSpaces', false).then((r) => describe(activeLogin(r)), () => {});
        if (/sign.in|login|sso/i.test(err.message)) throw conflict('CODEX_SPACE_LOGIN');
        throw err;
      }
      if (result?.loginId) throw conflict('CODEX_SPACE_LOGIN');
      const current = activeLogin(result);
      if (!current || current.sessionId !== login.sessionId ||
          current.selectedWorkspaceAccountId !== target.accountId) {
        throw conflict('CODEX_SPACE_CHANGED');
      }
      // On hosts without saved-account support, switch returns only the
      // selected row. Retain the membership we just validated for switching back.
      return describe({ ...current, workspaces: login.workspaces });
    } finally {
      switching = false;
      if (pendingChange) {
        pendingChange = undefined;
        onChange(state.active);
      }
    }
  }

  // A host-side login change, including one between backend restarts, must
  // never resume the last workspace's thread under a different identity.
  async function verifyTurn(key, groupSpace) {
    if (switching) throw conflict('CODEX_BUSY');
    const matches = () => groupSpace != null
      ? groupSpace === namespace() : key.split('\0')[1] === agentKey();
    if (!matches()) throw conflict('CODEX_SPACE_CHANGED');
    if (!state.active) return;
    let login;
    try {
      login = loginFrom(await pool.callDriver('listSpaces', false));
    } catch (_) {
      throw conflict('CODEX_SPACE_UNAVAILABLE');
    }
    const snapshot = describe(login);
    if (!snapshot.activeId || switching || !matches()) throw conflict('CODEX_SPACE_CHANGED');
  }

  return { list, select, verifyTurn, refreshCatalog, namespace, agentKey,
    activeId: () => state.active, isSwitching: () => switching };
}

module.exports = { createCodexWorkspaces, SPACE_FILE };
