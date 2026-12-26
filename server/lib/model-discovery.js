'use strict';

// Dynamic model discovery: read the model list each agent CLI actually offers so
// the picker tracks the installed binary instead of a hand-maintained catalog.
// When a CLI updates (e.g. `claude update` adds Fable 5), the new models appear
// here automatically — no code change.
//
// Each strategy returns model options (newest first, optionally with per-model
// effort metadata) or null when discovery is unavailable; agent-options falls
// back to its static catalog in that case. Results are cached per agent and
// keyed by the resolved binary plus relevant CLI cache files, so an update busts
// the cache while steady-state calls stay a cheap map lookup.
//
// Set RELAY_MODEL_DISCOVERY=0 to disable and always use the static catalog.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createJsonStore } = require('./json-store');
const { cliCommand, resolveBin } = require('./cli-paths');

const DISABLED =
  process.env.RELAY_MODEL_DISCOVERY === '0' ||
  process.env.RELAY_MODEL_DISCOVERY === 'false';

// agentKey -> { stamp, models, checkedAt }. models is a non-empty array or null;
// both are cached so a missing/empty result never re-spawns on every turn.
const cache = new Map();

// Locating and stamping a CLI scans the file system, and the option pickers ask
// for the catalog on every open, so checking the binary per call would put that
// on a hot path. Look for a new binary at most this often;
// `clearModelDiscoveryCache` still busts the entry immediately after a CLI
// update.
const RECHECK_MS = 60_000;

function fileStamp(filePath) {
  try {
    const s = fs.statSync(filePath);
    return `${filePath}:${s.size}:${s.mtimeMs}`;
  } catch (_err) {
    return null;
  }
}

// ---- codex -------------------------------------------------------------------

const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const SAFE_EFFORT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

// serviceTiers is authoritative, including an empty list. The older field
// contains names instead of objects. A CLI predating both keeps its Fast toggle.
function codexServiceTiers(item, speedPolicy) {
  const raw = item.serviceTiers ?? item.service_tiers ??
    item.additionalSpeedTiers ?? item.additional_speed_tiers;
  if (!Array.isArray(raw)) return speedPolicy?.fast === false ? [] : undefined;
  return raw.map((tier) => typeof tier === 'string' ? tier : tier?.id)
    .filter((id) => id === 'ultrafast'
      ? speedPolicy?.ultrafast !== false
      : speedPolicy?.fast !== false && (id === 'priority' || id === 'fast'));
}

function optionLabel(id) {
  if (id === 'xhigh') return 'Extra high';
  return id
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

// `codex debug models` and app-server's `model/list` expose the same catalog in
// snake_case and camelCase respectively. Accept both shapes so discovery stays
// coupled to Codex's structured metadata rather than guessing ids from strings
// embedded in the binary. Each model keeps its own ordered reasoning choices.
function parseCodexCatalog(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch (_err) {
      return [];
    }
  }
  const entries = Array.isArray(parsed && parsed.models)
    ? parsed.models
    : Array.isArray(parsed && parsed.data)
      ? parsed.data
      : [];
  const models = [];
  const seen = new Set();
  for (let index = 0; index < entries.length; index += 1) {
    const item = entries[index];
    if (!item || typeof item !== 'object') continue;
    if (item.visibility && item.visibility !== 'list') continue;
    if (item.hidden === true) continue;
    const id = String(item.slug || item.id || item.model || '').trim();
    const cliModel = String(item.slug || item.model || item.id || '').trim();
    if (
      !SAFE_MODEL_ID_RE.test(id) ||
      !SAFE_MODEL_ID_RE.test(cliModel) ||
      seen.has(id)
    ) {
      continue;
    }

    const rawEfforts = Array.isArray(item.supported_reasoning_levels)
      ? item.supported_reasoning_levels
      : Array.isArray(item.supportedReasoningEfforts)
        ? item.supportedReasoningEfforts
        : [];
    const efforts = [];
    const seenEfforts = new Set();
    for (const rawEffort of rawEfforts) {
      const effort = String(
        rawEffort && (rawEffort.effort || rawEffort.reasoningEffort) || '',
      ).trim();
      if (!SAFE_EFFORT_ID_RE.test(effort) || seenEfforts.has(effort)) continue;
      seenEfforts.add(effort);
      efforts.push({
        id: effort,
        label: optionLabel(effort),
        description:
          typeof rawEffort.description === 'string'
            ? rawEffort.description.trim() || undefined
            : undefined,
        args: ['-c', `model_reasoning_effort=${effort}`],
      });
    }
    const requestedDefault = String(
      item.default_reasoning_level || item.defaultReasoningEffort || '',
    ).trim();
    const defaultEffort = efforts.some((effort) => effort.id === requestedDefault)
      ? requestedDefault
      : efforts[0] && efforts[0].id;

    const serviceTiers = codexServiceTiers(item, parsed.speedPolicy);
    seen.add(id);
    models.push({
      id,
      label: String(item.display_name || item.displayName || id).trim() || id,
      description:
        typeof item.description === 'string'
          ? item.description.trim() || undefined
          : undefined,
      args: ['-m', cliModel],
      efforts,
      defaultEffort,
      ...(serviceTiers && { serviceTiers }),
      _priority:
        Number.isFinite(Number(item.priority)) ? Number(item.priority) : index,
      _isDefault: item.isDefault === true,
      _index: index,
    });
  }
  models.sort(
    (a, b) =>
      Number(b._isDefault) - Number(a._isDefault) ||
      a._priority - b._priority ||
      a._index - b._index,
  );
  return models.map(({ _priority, _isDefault, _index, ...model }) => model);
}

// model/list reflects the active workspace's entitlements. Keep this override
// only in memory and invalidate it together with discovery when switching.
let codexCatalog = null;

function setCodexCatalog(raw) {
  const models = parseCodexCatalog(raw);
  codexCatalog = models.length ? models : null;
  cache.delete('codex');
}

function codexHome() {
  const configured = String(process.env.CODEX_HOME || '').trim();
  return configured || path.join(os.homedir(), '.codex');
}

function readCodexCache({ maxAgeMs } = {}) {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(codexHome(), 'models_cache.json'), 'utf8'),
    );
    const cacheVersion = String(parsed.client_version || '').trim();
    if (!cacheVersion) return [];
    const command = cliCommand('codex', ['--version']);
    if (!command) return [];
    const versionResult = spawnSync(command.cmd, command.args, {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    const match = String(versionResult.stdout || '').match(
      /\d+\.\d+\.\d+(?:[-+][^\s]+)?/,
    );
    if (versionResult.status !== 0 || !match || match[0] !== cacheVersion) {
      return [];
    }
    if (Number.isFinite(maxAgeMs)) {
      const fetchedAt = Date.parse(String(parsed.fetched_at || ''));
      if (!Number.isFinite(fetchedAt) || Date.now() - fetchedAt > maxAgeMs) {
        return [];
      }
    }
    return parseCodexCatalog(parsed);
  } catch (_err) {
    return [];
  }
}

function runCodexCatalog(args, timeout = 5000) {
  const command = cliCommand('codex', args);
  if (!command) return [];
  const result = spawnSync(command.cmd, command.args, {
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.status !== 0) return [];
  return parseCodexCatalog(String(result.stdout || ''));
}

// ---- shared helpers ----------------------------------------------------------

// `codex` on PATH is normally a thin JS launcher. Stamp the per-platform Rust
// binary inside the package so an npm update invalidates discovery even when the
// launcher's path remains unchanged.
function locateCodexBinary() {
  const launcher = resolveBin('codex');
  if (!launcher) return null;
  const pkgRoot = path.dirname(path.dirname(launcher));
  const vendorParent = path.join(pkgRoot, 'node_modules', '@openai');
  let scopes;
  try {
    scopes = fs.readdirSync(vendorParent);
  } catch (_err) {
    return launcher;
  }
  for (const name of scopes) {
    if (!name.startsWith('codex-')) continue;
    const vendorDir = path.join(vendorParent, name, 'vendor');
    let targets;
    try {
      targets = fs.readdirSync(vendorDir);
    } catch (_err) {
      continue;
    }
    for (const target of targets) {
      for (const exe of ['codex', 'codex.exe']) {
        const candidate = path.join(vendorDir, target, 'bin', exe);
        if (fs.existsSync(candidate)) return fs.realpathSync(candidate);
      }
    }
  }
  return launcher;
}

const STRATEGIES = {
  codex: {
    locate: () => locateCodexBinary(),
    discover: () => {
      const freshCache = readCodexCache({ maxAgeMs: 5 * 60 * 1000 });
      if (freshCache.length) return freshCache;
      const live = runCodexCatalog(['debug', 'models'], 5000);
      if (live.length) return live;
      const bundled = runCodexCatalog(
        ['debug', 'models', '--bundled'],
        3000,
      );
      if (bundled.length) return bundled;
      const cached = readCodexCache();
      return cached.length ? cached : null;
    },
  },
};

// Catalogs that come from asking the CLI rather than reading its files, fetched
// asynchronously by refreshAgentModels in agents.js: Claude from its handshake,
// Cursor over ACP (`cursor/list_available_models`; no CLI command prints the ids
// its ACP server accepts), OpenCode from `opencode models` (its free list changes
// server-side), Hermes from its configured model. The last list is kept on disk
// so the picker survives a restart without a subprocess.
const REPORTED_MODELS_FILE = process.env.RELAY_REPORTED_MODELS_FILE
  ? path.resolve(process.env.RELAY_REPORTED_MODELS_FILE)
  : path.join(__dirname, '..', 'reported-models.json');
const reportedStore = createJsonStore(REPORTED_MODELS_FILE, { defaultValue: {} });
const REPORTED_ID_RE = /^[\x21-\x7e]{1,200}$/;

function reportedText(value, fallback) {
  const text = typeof value === 'string' ? value.trim().slice(0, 120) : '';
  return text || fallback;
}

// Why Fast mode is off, for the reasons that last. The others are a check that
// has not finished or failed, which says nothing about the account.
const FAST_OFF_REASONS = new Set([
  'free', 'preference', 'extra_usage_disabled', 'not_first_party', 'disabled_by_env',
]);

// One picker entry per Claude model, default first. The CLI's alias rows
// (`default`, `opus`, ...) name the model they resolve to, and each model is
// listed once under that full id, so a stored choice never moves to another
// model when an alias does. `noFast` says why the Fast switch cannot work. A
// CLI too old to report efforts or Fast mode leaves those open.
function parseClaudeCatalog({ models: listed, fastOff } = {}) {
  const rows = (Array.isArray(listed) ? listed : []).filter(Boolean);
  const reportsEfforts = rows.some((row) => Array.isArray(row.supportedEffortLevels));
  const reportsFast = rows.some((row) => row.supportsFastMode);
  const models = new Map();
  for (const row of rows) {
    const id = String(row.resolvedModel || row.value || '').replace(/-\d{8}$/, '');
    if (!REPORTED_ID_RE.test(id) || models.has(id)) continue;
    const known = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/.exec(id);
    const label = known
      ? `${optionLabel(known[1])} ${known[2]}${known[3] ? `.${known[3]}` : ''}`
      : reportedText(row.value === 'default' ? '' : row.displayName, id);
    const model = { id, label, auto: row.supportsAutoMode === true };
    if (reportsEfforts) {
      model.efforts = (row.supportedEffortLevels || [])
        .filter((effort) => SAFE_EFFORT_ID_RE.test(effort))
        .map((effort) => ({ id: effort, label: optionLabel(effort) }));
    }
    if (reportsFast && !row.supportsFastMode) model.noFast = 'model';
    else if (FAST_OFF_REASONS.has(fastOff)) model.noFast = fastOff;
    models.set(id, model);
  }
  return [...models.values()];
}

// One picker entry per Cursor model: `[{ value, name, configOptions }]`. The
// effort control is the model's thought-level select that is not an on/off
// switch (its id varies: effort, reasoning_effort, reasoning), and `fast` is
// the speed switch. Context size and thinking stay at the model's default.
function parseCursorCatalog(raw) {
  if (!Array.isArray(raw)) return [];
  const models = [];
  const seen = new Set();
  for (const item of raw) {
    const id = item && item.value;
    if (typeof id !== 'string' || !REPORTED_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const model = { id, label: reportedText(item.name, id) };
    for (const option of Array.isArray(item.configOptions) ? item.configOptions : []) {
      if (!option || typeof option.id !== 'string' || !REPORTED_ID_RE.test(option.id)) continue;
      const values = (Array.isArray(option.options) ? option.options : []).filter(
        (choice) => choice && typeof choice.value === 'string' && REPORTED_ID_RE.test(choice.value),
      );
      const onOff = values.length === 2 && values.every((v) => v.value === 'true' || v.value === 'false');
      if (option.id === 'fast' && onOff) {
        model.fast = true;
      } else if (option.category === 'thought_level' && !onOff && values.length && !model.effortOption) {
        model.effortOption = option.id;
        model.efforts = values.map((v) => ({ id: v.value, label: reportedText(v.name, v.value) }));
        const current = values.find((v) => v.value === option.currentValue);
        model.defaultEffort = (current || values[0]).value;
      }
    }
    models.push(model);
  }
  return models;
}

// Current agy prints a stable model id and display name separated by a tab.
function parseAgyModels(stdout) {
  const models = new Map();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const [id, label] = line.trim().split('\t');
    if (!id || !label || !REPORTED_ID_RE.test(id)) continue;
    models.set(id, { id, label: reportedText(label, id) });
  }
  return groupAgyModels([...models.values()]);
}

// agy lists variants in its own order (medium, high, low); efforts read low → max like the other agents.
const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

function groupAgyModels(models) {
  const groups = new Map();
  for (const model of models) {
    const match = /^(.*)-(low|medium|high|xhigh|max)$/.exec(model.id);
    const key = match ? match[1] : model.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ model, effort: match && match[2] });
  }
  return [...groups.entries()].map(([id, variants]) => {
    if (variants.length < 2 || variants.some((v) => !v.effort)) return variants[0].model;
    variants.sort((a, b) => AGY_EFFORTS.indexOf(a.effort) - AGY_EFFORTS.indexOf(b.effort));
    return {
      id,
      label: variants[0].model.label.replace(/ \([^()]+\)$/, ''),
      efforts: variants.map(({ effort }) => ({ id: effort, label: effort.charAt(0).toUpperCase() + effort.slice(1) })),
      defaultEffort: variants.some((v) => v.effort === 'medium') ? 'medium' : variants[0].effort,
      variants: Object.fromEntries(variants.map(({ model, effort }) => [effort, model.id])),
    };
  });
}

// `opencode models` prints one `provider/model` per line: the free models plus
// every provider configured on the host. A model id may itself contain `/`
// (openrouter/anthropic/...), so only the first segment is the provider.
function parseOpenCodeModels(stdout) {
  const models = [];
  const seen = new Set();
  for (const line of String(stdout || '').split('\n')) {
    const id = line.trim();
    const slash = id.indexOf('/');
    if (slash < 1 || !REPORTED_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: reportedText(id.slice(slash + 1), id),
      description: id.slice(0, slash),
    });
  }
  return models;
}

// Hermes runs the model configured on the host (`hermes model`), so its picker
// shows that one name under the id `default`, which Relay never sends.
function hermesModelOptions(model, provider) {
  const label = reportedText(model, '');
  if (!label) return [];
  return [{ id: 'default', label, description: reportedText(provider, '') || undefined }];
}

// Keeps the last non-empty list, so a failed query never empties a picker.
function recordReportedModels(agentKey, models) {
  if (!models.length) return;
  const all = reportedStore.load();
  if (JSON.stringify(all[agentKey]) === JSON.stringify(models)) return;
  all[agentKey] = models;
  reportedStore.save(all);
}

function recordCursorCatalog(raw) {
  recordReportedModels('cursor', parseCursorCatalog(raw));
}

function reportedModelsFor(agentKey) {
  const list = reportedStore.load()[agentKey];
  return Array.isArray(list) && list.length ? list : null;
}

// Identity of everything a discovered catalog depends on: the CLI binary, plus
// the CLI's own model cache for codex.
function stampFor(agentKey, bin) {
  const extra =
    agentKey === 'codex'
      ? fileStamp(path.join(codexHome(), 'models_cache.json')) || ''
      : '';
  return `${fileStamp(bin) || ''}|${extra}`;
}

// Discovered model options for an agent, or null to fall back to the static
// catalog. Cached by binary/cache stamps so CLI and catalog updates refresh it.
function discoverModels(agentKey) {
  if (DISABLED) return null;
  if (agentKey === 'codex' && codexCatalog) return codexCatalog;
  const strategy = STRATEGIES[agentKey];
  if (!strategy) return reportedModelsFor(agentKey);
  const now = Date.now();
  const cached = cache.get(agentKey);
  if (cached && now - cached.checkedAt < RECHECK_MS) return cached.models;
  try {
    const bin = strategy.locate();
    if (!bin) {
      // Remember "not installed" too, so a host without this CLI does not pay a
      // subprocess on every call just to learn that again.
      cache.set(agentKey, { stamp: '', models: null, checkedAt: now });
      return null;
    }
    const stamp = stampFor(agentKey, bin);
    if (cached && cached.stamp === stamp) {
      cached.checkedAt = now;
      return cached.models;
    }
    let models = null;
    try {
      models = strategy.discover(bin);
    } catch (_err) {
      models = null;
    }
    const normalized = Array.isArray(models) && models.length ? models : null;
    cache.set(agentKey, {
      // Discovery can rewrite the CLI's own model cache, so stamp again after it
      // ran instead of trusting the value read before.
      stamp: stampFor(agentKey, bin),
      models: normalized,
      checkedAt: Date.now(),
    });
    return normalized;
  } catch (_err) {
    return null;
  }
}

function clearModelDiscoveryCache(agentKey) {
  if (!agentKey || agentKey === 'codex') codexCatalog = null;
  if (agentKey) cache.delete(agentKey);
  else cache.clear();
}

module.exports = {
  parseAgyModels,
  groupAgyModels,
  clearModelDiscoveryCache,
  discoverModels,
  hermesModelOptions,
  parseClaudeCatalog,
  parseCodexCatalog,
  setCodexCatalog,
  parseCursorCatalog,
  parseOpenCodeModels,
  recordCursorCatalog,
  recordReportedModels,
};
