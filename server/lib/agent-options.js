'use strict';

// Single source of truth for the per-agent Model / Effort / Permission controls
// exposed in the chat composer's "+" drawer. The tables feed normalized settings
// into the Claude SDK, ACP, and Codex app-server without
// making the runners duplicate validation.
//
// Capability-aware: each agent only exposes the controls supported by its CLI.
// Hermes, for example, has no per-invocation model or effort flag.
//
// Every group is an explicit, named choice — there is no opaque "default" entry,
// so the user always knows exactly which model, reasoning effort, and permission
// tier is in effect. A never-configured scope starts from AGENT_DEFAULTS below.

const fs = require('fs');
const path = require('path');

const { discoverModels, groupAgyModels } = require('./model-discovery');
const { getWorkspaceRoot } = require('./workdir');

// Static fallback model catalog. The live list normally comes from
// model-discovery (what the installed CLI offers, its default first, including
// legacy and brand-new models). These entries are used only when discovery is
// unavailable or disabled (RELAY_MODEL_DISCOVERY=0). Newer or older pinned ids
// can be added without a code change via models-extra.json (see
// mergeExtraModels).
const BASE_MODELS = {
  agy: [],
  // Static fallback only — normally replaced by live discovery. Ids match the
  // discovered scheme (full model id) so toggling discovery never churns a
  // stored selection.
  claude: [
    { id: 'claude-opus-5-6', label: 'Opus 5.6' },
    { id: 'claude-sonnet-5-6', label: 'Sonnet 5.6' },
    { id: 'claude-fable-5-2', label: 'Fable 5.2' },
    { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
  ],
  codex: [
    {
      id: 'gpt-5.5',
      label: 'GPT-5.5 (recommended)',
      description: 'Strongest option for complex coding and agentic work.',
    },
    {
      id: 'gpt-5.4',
      label: 'GPT-5.4',
      description: 'Strong coding and reasoning for pinned GPT-5.4 workflows.',
    },
    {
      id: 'gpt-5.4-mini',
      label: 'GPT-5.4 Mini (fast)',
      description: 'Faster, lower-cost option for lighter coding tasks.',
    },
  ],
  // OpenCode's live list comes from `opencode models` (see model-discovery):
  // its free models, which change server-side, plus every provider configured
  // on the host. This one stands in until that first answer.
  opencode: [
    { id: 'opencode/big-pickle', label: 'big-pickle', description: 'opencode' },
  ],
  // Hermes' picker shows the one model configured on the host (`hermes
  // model`), reported as `default`; models-extra.json pins add real ids.
  hermes: [],
  // Cursor's live catalog is the one its ACP server lists (see
  // model-discovery). Auto is the only id known before that.
  cursor: [{ id: 'default', label: 'Auto' }],
};

const EFFORTS = {
  // Claude Code has a native --effort flag (low|medium|high|xhigh|max).
  claude: [
    { id: 'low', label: 'Low' },
    { id: 'medium', label: 'Medium' },
    { id: 'high', label: 'High' },
    { id: 'xhigh', label: 'Extra high' },
    { id: 'max', label: 'Max' },
  ],
  // Codex exposes reasoning effort via a config override, not a flag.
  codex: [
    { id: 'minimal', label: 'Minimal' },
    { id: 'low', label: 'Low' },
    { id: 'medium', label: 'Medium' },
    { id: 'high', label: 'High' },
    { id: 'xhigh', label: 'Extra high' },
  ],
  // opencode exposes reasoning effort via `--variant`, but valid variants are
  // model-specific (an unsupported one errors), so it stays opt-in with no
  // default — selecting one adds `--variant <id>`.
  opencode: [
    { id: 'minimal', label: 'Minimal' },
    { id: 'medium', label: 'Medium' },
    { id: 'high', label: 'High' },
    { id: 'max', label: 'Max' },
  ],
  // Hermes has no per-invocation reasoning-effort flag.
  hermes: [],
};

// Fast mode is limited to the CLIs with a real speed tier. Both values are
// explicit so Relay overrides (rather than mutates or inherits) the host user's
// global CLI preference on every invocation. Cursor applies it only to models
// that have a fast option.
const FAST_CHOICES = [
  { id: 'off', label: 'Off' },
  { id: 'on', label: 'On' },
];
const FAST_MODES = {
  claude: FAST_CHOICES,
  cursor: FAST_CHOICES,
};

// Keep the original on/off ids for stored settings and older clients. Codex
// names Fast "priority" on newer models. Standard always overrides the host's
// default, including when a previously selected tier disappears.
function codexSpeeds(model) {
  const tiers = model?.serviceTiers ?? ['fast'];
  const options = [{ id: 'off', label: 'Standard', serviceTier: 'default' }];
  if (tiers.includes('priority') || tiers.includes('fast')) {
    options.push({
      id: 'on', label: 'Fast', serviceTier: tiers.includes('priority') ? 'priority' : 'fast',
    });
  }
  if (tiers.includes('ultrafast')) {
    options.push({ id: 'ultrafast', label: 'Ultrafast', serviceTier: 'ultrafast' });
  }
  return options;
}

// Ultracode is a Claude Code setting beside the effort level, not a level: with
// it on, Claude plans multi-agent workflows for substantive tasks. The CLI
// ignores it on a model without `xhigh`.
const ULTRACODE_MODES = { claude: FAST_CHOICES };

// Permission tiers. AGENT_DEFAULTS below picks the initial tier per agent. Codex
// keeps approvals off on every tier, so the sandbox is the whole boundary:
// Relay has no approval UI for tools, so a prompt has no one to answer it.
const PERMISSIONS = {
  agy: [
    { id: 'cautious', label: 'Cautious', description: 'Refuse tool requests that need approval.' },
    { id: 'bypass', label: 'Auto-approve', description: 'Approve all tool requests.' },
  ],
  claude: [
    {
      id: 'bypass',
      label: 'Bypass (full auto)',
      description: 'Skip all permission checks.',
    },
    {
      id: 'auto',
      label: 'Auto',
      description: 'Claude checks each action and refuses risky ones.',
    },
    {
      id: 'acceptEdits',
      label: 'Auto-accept edits',
      description: 'Auto-approve file edits; refuse commands that need approval.',
    },
    {
      id: 'plan',
      label: 'Plan only (read-only)',
      description: 'Read and plan, but make no changes.',
    },
  ],
  codex: [
    {
      id: 'workspace-write',
      label: 'Workspace write',
      description: 'Edit inside the workspace; network/other paths blocked.',
    },
    {
      id: 'read-only',
      label: 'Read only',
      description: 'Inspect files but make no changes.',
    },
    {
      id: 'full-access',
      label: 'Full access',
      description: 'No sandbox restrictions, approvals auto-skipped.',
    },
  ],
  // opencode and hermes run over ACP, where approval requests come to Relay
  // itself. Until there is an approval UI the default tier approves them all,
  // and the cautious tier refuses — which is at least deterministic, where a
  // non-interactive CLI run could stall.
  opencode: [
    {
      id: 'bypass',
      label: 'Bypass (full auto)',
      description: 'Auto-approve every tool, including edits and commands.',
    },
    {
      id: 'ask',
      label: 'Ask',
      description: 'Refuse anything that needs approval; edits may be blocked.',
    },
  ],
  hermes: [
    {
      id: 'yolo',
      label: 'Auto-approve (yolo)',
      description: 'Bypass all approval prompts.',
    },
    {
      id: 'cautious',
      label: 'Cautious',
      description: 'Refuse anything that needs approval; edits are blocked.',
    },
  ],
  // Cursor's ACP modes.
  cursor: [
    {
      id: 'bypass',
      label: 'Bypass (full auto)',
      description: 'Auto-approve every tool, including edits and commands.',
    },
    {
      id: 'plan',
      label: 'Plan only (read-only)',
      description: 'Read and plan, but make no changes.',
    },
    {
      id: 'ask',
      label: 'Ask only (read-only)',
      description: 'Answer questions without edits or commands.',
    },
  ],
};

// The tiers of each agent that approve commands on their own or run
// unsandboxed. An isolated install (RELAY_WORKSPACE_ROOT) does not offer them,
// and a stored choice of one falls back to the agent's first remaining tier.
const UNCONFINED_PERMISSIONS = {
  agy: ['bypass'],
  claude: ['bypass', 'auto'],
  codex: ['full-access'],
  opencode: ['bypass'],
  hermes: ['yolo'],
  cursor: ['bypass'],
};

function permissionsFor(agentKey) {
  const tiers = PERMISSIONS[agentKey] || [];
  if (!getWorkspaceRoot()) return tiers;
  return tiers.filter((tier) => !UNCONFINED_PERMISSIONS[agentKey].includes(tier.id));
}

// CLI invocation + how to query/update each binary.
const CLI = {
  agy: { bin: 'agy', versionArgs: ['--version'], updateArgs: ['update'] },
  claude: { bin: 'claude', versionArgs: ['--version'], updateArgs: ['update'] },
  codex: { bin: 'codex', versionArgs: ['--version'], updateArgs: ['update'] },
  opencode: { bin: 'opencode', versionArgs: ['--version'], updateArgs: ['upgrade'] },
  hermes: { bin: 'hermes', versionArgs: ['--version'], updateArgs: ['update'] },
  cursor: { bin: 'agent', versionArgs: ['--version'], updateArgs: ['update'] },
};

// The initial effort / permission for a never-configured scope. Every value is
// a real, user-visible option id (no opaque "default") so the effective setting
// is always knowable. The model default is derived from the live catalog (its
// first entry) rather than pinned here, so it tracks the installed CLI. Claude
// starts on full bypass, so a turn started from a phone never stops on a
// command it may not run; codex writes within the workspace (approvals disabled
// so exec never hangs).
const AGENT_DEFAULTS = {
  agy: { permission: 'cautious' },
  claude: { effort: 'medium', permission: 'bypass', fast: 'off', ultracode: 'off' },
  codex: { effort: 'medium', permission: 'workspace-write', fast: 'off' },
  // Non-interactive defaults that can actually do work; effort stays unset
  // (model-specific) and opencode's model default comes from the catalog.
  opencode: { permission: 'bypass' },
  hermes: { permission: 'yolo' },
  // Auto, not the newest catalog entry: other models may need a paid plan.
  // Effort defaults per model from the catalog.
  cursor: { model: 'default', permission: 'bypass', fast: 'off' },
};

// Agents whose model group gets an automatic default (the newest catalog entry
// or the CLI's configured default when available).
const MODEL_DEFAULT_AGENTS = new Set(['claude', 'codex', 'opencode', 'hermes', 'agy']);

const EXTRA_MODELS_FILE = path.join(__dirname, '..', 'models-extra.json');

// Parsed models-extra.json, re-read only when the file's mtime/size changes.
// modelsFor runs on every turn and every option-picker open, so the common case
// (no such file) must not cost a failing read each time.
let extraModelsCache = { stamp: null, value: null };

function readExtraModels() {
  let stamp;
  try {
    const stat = fs.statSync(EXTRA_MODELS_FILE);
    stamp = `${stat.size}:${stat.mtimeMs}`;
  } catch (_err) {
    stamp = '';
  }
  if (extraModelsCache.stamp === stamp) return extraModelsCache.value;
  let value = null;
  if (stamp) {
    try {
      value = JSON.parse(fs.readFileSync(EXTRA_MODELS_FILE, 'utf-8'));
    } catch (_err) {
      value = null;
    }
  }
  extraModelsCache = { stamp, value };
  return value;
}

// Merge user-supplied pinned models from models-extra.json on top of the base
// catalog. Entries are appended (deduped by id); a brand-new model becomes
// selectable by editing that file alone, no redeploy. Malformed files are
// ignored so a typo never breaks the options endpoint.
function mergeExtraModels(agentKey, base) {
  const extra = readExtraModels();
  const list = extra && Array.isArray(extra[agentKey]) ? extra[agentKey] : null;
  if (!list) return base;
  const seen = new Set(base.map((m) => m.id));
  const merged = base.slice();
  for (const item of list) {
    if (!item || typeof item.id !== 'string' || seen.has(item.id)) continue;
    seen.add(item.id);
    const model = {
      id: item.id,
      label: item.label || item.id,
      description:
        typeof item.description === 'string' ? item.description : undefined,
    };
    if (agentKey === 'codex' && Array.isArray(item.efforts)) {
      const effortIds = new Set();
      model.efforts = item.efforts
        .map((raw) => {
          const rawId = typeof raw === 'string' ? raw : raw && raw.id;
          const id = String(rawId || '').trim();
          if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id) || effortIds.has(id)) {
            return null;
          }
          effortIds.add(id);
          return {
            id,
            label:
              raw && typeof raw.label === 'string'
                ? raw.label
                : id === 'xhigh'
                  ? 'Extra high'
                  : id.charAt(0).toUpperCase() + id.slice(1),
            description:
              raw && typeof raw.description === 'string'
                ? raw.description
                : undefined,
          };
        })
        .filter(Boolean);
      const requestedDefault = String(item.defaultEffort || '').trim();
      model.defaultEffort = effortIds.has(requestedDefault)
        ? requestedDefault
        : model.efforts[0] && model.efforts[0].id;
    }
    merged.push(model);
  }
  return merged;
}

function fallbackModelsFor(agentKey) {
  const models = BASE_MODELS[agentKey] || [];
  if (agentKey !== 'codex') return models;
  const supported = new Set(['low', 'medium', 'high', 'xhigh']);
  const efforts = EFFORTS.codex.filter((effort) => supported.has(effort.id));
  return models.map((model) => ({
    ...model,
    efforts,
    defaultEffort: 'medium',
  }));
}

// Cursor's plan includes Auto and Cursor's own models (Grok, Composer); every
// other model bills prepaid usage from the first request.
const CURSOR_INCLUDED_RE = /^(?:default$|grok-|composer-)/;

// Family and [major, minor] of an id, or null when the id has no known shape.
const MODEL_VERSION_PARSERS = {
  claude(id) {
    const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/.exec(id);
    return m && { family: m[1], version: [Number(m[2]), Number(m[3] || 0)] };
  },
  codex(id) {
    const m = /^gpt-(\d+)(?:\.(\d+))?-([a-z]+)$/.exec(id);
    return m && { family: m[3], version: [Number(m[1]), Number(m[2] || 0)] };
  },
};

function compareVersions(a, b) {
  return a[0] - b[0] || a[1] - b[1];
}

// Legacy: not the newest of its family, or a family with nothing in the newest
// major generation. Ids of unknown shape stay current.
function legacyModelIds(models, parse) {
  const parsed = [];
  for (const model of models) {
    const info = parse(model.id);
    if (info) parsed.push({ id: model.id, ...info });
  }
  if (!parsed.length) return new Set();
  const newestMajor = Math.max(...parsed.map((p) => p.version[0]));
  const newest = new Map();
  for (const p of parsed) {
    const seen = newest.get(p.family);
    if (!seen || compareVersions(p.version, seen) > 0) newest.set(p.family, p.version);
  }
  return new Set(
    parsed
      .filter(
        (p) =>
          p.version[0] < newestMajor ||
          compareVersions(p.version, newest.get(p.family)) < 0,
      )
      .map((p) => p.id),
  );
}

// The picker lists grouped models on a second page: `paid` for Cursor models
// outside the plan, `legacy` for Claude/Codex models a newer one replaced.
function withModelGroups(agentKey, models) {
  if (agentKey === 'cursor') {
    return models.map((model) =>
      CURSOR_INCLUDED_RE.test(model.id) ? model : { ...model, group: 'paid' },
    );
  }
  const parse = MODEL_VERSION_PARSERS[agentKey];
  if (!parse) return models;
  const legacy = legacyModelIds(models, parse);
  return models.map((model) =>
    legacy.has(model.id) ? { ...model, group: 'legacy' } : model,
  );
}

function modelsFor(agentKey) {
  // Prefer the live list the installed CLI ships (so the picker tracks the
  // binary, including brand-new models); fall back to the static catalog when
  // discovery is unavailable. User pins from models-extra.json apply either way.
  const discovered = discoverModels(agentKey);
  const base =
    discovered && discovered.length ? discovered : fallbackModelsFor(agentKey);
  return withModelGroups(agentKey, mergeExtraModels(agentKey,
    agentKey === 'agy' ? groupAgyModels(base) : base));
}

function effortOptionsFor(agentKey, model) {
  if (model && Array.isArray(model.efforts)) {
    return model.efforts;
  }
  return EFFORTS[agentKey] || [];
}

function effortDefaultFor(agentKey, model, efforts) {
  if (!efforts.length) return null;
  const requested =
    model && typeof model.defaultEffort === 'string'
      ? model.defaultEffort
      : (AGENT_DEFAULTS[agentKey] || {}).effort;
  return efforts.find((option) => option.id === requested) || null;
}

function defaultsForModels(agentKey, models) {
  const defaults = { ...(AGENT_DEFAULTS[agentKey] || {}) };
  let defaultModel = null;
  if (MODEL_DEFAULT_AGENTS.has(agentKey) && models.length) {
    [defaultModel] = models;
    defaults.model = defaultModel.id;
  }
  const efforts = effortOptionsFor(agentKey, defaultModel);
  const effort = effortDefaultFor(agentKey, defaultModel, efforts);
  if (effort) defaults.effort = effort.id;
  else delete defaults.effort;
  const tiers = permissionsFor(agentKey);
  if (tiers.length && !tiers.some((tier) => tier.id === defaults.permission)) {
    defaults.permission = tiers[0].id;
  }
  return defaults;
}

function groupsFor(agentKey, settings) {
  const models = modelsFor(agentKey);
  const defaults = defaultsForModels(agentKey, models);
  const selectedModel = pick(models, settings && settings.model, defaults.model);
  return {
    model: models,
    effort: effortOptionsFor(agentKey, selectedModel),
    permission: permissionsFor(agentKey),
    fast: agentKey === 'codex' ? codexSpeeds(selectedModel) : FAST_MODES[agentKey] || [],
    ultracode: ULTRACODE_MODES[agentKey] || [],
    defaults,
    selectedModel,
  };
}

// Public-facing catalog and supported groups for GET /api/agent-options.
function describeAgent(agentKey) {
  const groups = groupsFor(agentKey);
  const strip = (list) =>
    list.map(({ id, label, description }) => ({ id, label, description }));
  const effortByModel = {};
  const defaultEffortByModel = {};
  const speedByModel = {};
  for (const model of groups.model) {
    if (agentKey === 'codex') speedByModel[model.id] = strip(codexSpeeds(model));
    const efforts = effortOptionsFor(agentKey, model);
    if (Array.isArray(model.efforts) || efforts.length) {
      effortByModel[model.id] = strip(efforts);
    }
    const effort = effortDefaultFor(agentKey, model, efforts);
    if (effort) defaultEffortByModel[model.id] = effort.id;
  }
  return {
    agent: agentKey,
    defaults: groups.defaults,
    supports: {
      model: groups.model.length > 0,
      effort:
        groups.effort.length > 0 ||
        groups.model.some(
          (model) => effortOptionsFor(agentKey, model).length > 0,
        ),
      permission: groups.permission.length > 0,
      fast: groups.fast.length > 0,
      ultracode: groups.ultracode.length > 0,
    },
    model: groups.model.map(({ id, label, description, group, noFast }) => ({
      id,
      label,
      description,
      group,
      noFast,
    })),
    effort: strip(groups.effort),
    effortByModel,
    defaultEffortByModel,
    ...(agentKey === 'codex' && { speedByModel }),
    permission: strip(groups.permission),
    fast: strip(groups.fast),
    ultracode: strip(groups.ultracode),
  };
}

function pick(list, id, fallbackId) {
  return (
    list.find((o) => o.id === id) ||
    list.find((o) => o.id === fallbackId) ||
    null
  );
}

// Normalize an arbitrary settings object to valid ids for the agent, dropping
// selections the agent doesn't support.
function normalizeSettings(agentKey, settings) {
  let s = settings || {};
  if (agentKey === 'agy') {
    for (const model of modelsFor(agentKey)) {
      const legacy = Object.entries(model.variants || {}).find(([, id]) => id === s.model);
      if (legacy) {
        s = { ...s, model: model.id, effort: s.effort || legacy[0] };
        break;
      }
    }
  }
  return settingsForGroups(agentKey, s, groupsFor(agentKey, s));
}

function settingsForGroups(agentKey, s, groups) {
  const out = {};
  const model = pick(groups.model, s.model, groups.defaults.model);
  if (model) out.model = model.id;
  const efforts = effortOptionsFor(agentKey, model);
  const defaultEffort = effortDefaultFor(agentKey, model, efforts);
  const effort = pick(efforts, s.effort, defaultEffort && defaultEffort.id);
  if (effort) out.effort = effort.id;
  let wanted = s.permission;
  // Older clients and stored Codex settings used bypass for full access.
  if (agentKey === 'codex' && wanted === 'bypass') wanted = 'full-access';
  // A model without Auto gets the next stricter tier, never the wider default.
  if (wanted === 'auto' && model && model.auto === false) wanted = 'acceptEdits';
  const permission = pick(groups.permission, wanted, groups.defaults.permission);
  if (permission) out.permission = permission.id;
  const fast = pick(groups.fast, s.fast, groups.defaults.fast);
  if (fast) out.fast = fast.id;
  const ultracode = pick(groups.ultracode, s.ultracode, groups.defaults.ultracode);
  if (ultracode) out.ultracode = ultracode.id;
  return out;
}

// Claude runs as a persistent Agent SDK session rather than a per-turn argv
// invocation, so its settings are resolved into SDK options instead of flags.
// The resolution itself is normalizeSettings', so the option tables above stay
// the single source of truth for both shapes.
const CLAUDE_PERMISSION_MODES = {
  bypass: 'bypassPermissions',
  auto: 'auto',
  acceptEdits: 'acceptEdits',
  plan: 'plan',
};

// The tiers a finished plan can be carried out on, as the choices of its card.
function claudePlanChoices() {
  return permissionsFor('claude')
    .filter((tier) => tier.id !== 'plan')
    .map((tier) => ({ ...tier, mode: CLAUDE_PERMISSION_MODES[tier.id] }));
}

function claudeSdkOptions(settings) {
  const chosen = normalizeSettings('claude', settings);
  const options = {};
  if (chosen.model) options.model = chosen.model;
  if (chosen.effort) options.effort = chosen.effort;
  const permissionMode = CLAUDE_PERMISSION_MODES[chosen.permission];
  if (permissionMode) {
    options.permissionMode = permissionMode;
    // The SDK requires this acknowledgement alongside full bypass; it is the
    // same gate the CLI's --dangerously-skip-permissions carries.
    if (permissionMode === 'bypassPermissions') {
      options.allowDangerouslySkipPermissions = true;
    }
  }
  const ultracode = chosen.ultracode === 'on';
  options.settings = { fastMode: chosen.fast === 'on', ultracode };
  if (ultracode) {
    // Workflows are off by default on some plans (Pro), which disables Ultracode.
    options.settings.enableWorkflows = true;
    // This tier refuses to start a workflow, and Relay has no approval UI. The
    // workflow's agents still run under the tier's own rules.
    if (permissionMode === 'acceptEdits') options.allowedTools = ['Workflow'];
  }
  return options;
}

// ACP agents (opencode, hermes, cursor, agy) hold a persistent session too, but their
// settings are applied over the protocol rather than as argv: the model with
// session/set_model, the permission tier as a session mode where the agent has
// one that matches, and in every case by deciding how Relay answers the agent's
// session/request_permission calls. Resolution stays normalizeSettings' so the
// option tables above remain the single source of truth.
//
// opencode's tiers have no mode to map onto — its `plan` mode disallows edits
// entirely, which is not what "Ask" means — so it relies on the answers alone.
const ACP_PERMISSION_MODES = {
  agy: { cautious: 'default', bypass: 'default' },
  hermes: { yolo: 'dont_ask', cautious: 'default' },
  cursor: { bypass: 'agent', plan: 'plan', ask: 'ask' },
};

// The tier that means "approve whatever the agent asks for". Every other tier
// refuses, because Relay has no approval UI to route the request to.
const ACP_AUTO_APPROVE = { agy: 'bypass', opencode: 'bypass', hermes: 'yolo', cursor: 'bypass' };

// Cursor applies a model and its parameters to its whole process, as config
// options: the model first, since choosing it resets the rest.
function cursorConfigOptions(chosen) {
  const model = modelsFor('cursor').find((item) => item.id === chosen.model);
  if (!model) return [];
  const list = [['model', model.id]];
  if (model.effortOption && chosen.effort) list.push([model.effortOption, chosen.effort]);
  if (model.fast) list.push(['fast', chosen.fast === 'on' ? 'true' : 'false']);
  return list;
}

function acpSessionOptions(agentKey, settings) {
  const chosen = normalizeSettings(agentKey, settings);
  const modes = ACP_PERMISSION_MODES[agentKey] || {};
  const options = {
    modelId: chosen.model || null,
    modeId: modes[chosen.permission] || null,
    approve: chosen.permission === ACP_AUTO_APPROVE[agentKey],
  };
  // Hermes names models `provider:model` over ACP, while its config and
  // models-extra.json use the CLI's `provider/model` form. Translate so a
  // pinned id keeps selecting the same model. `default` is the host's own
  // configured model, which Hermes already runs.
  if (agentKey === 'hermes' && options.modelId) {
    options.modelId =
      options.modelId === 'default' ? null : options.modelId.replace('/', ':');
  }
  if (agentKey === 'agy' && chosen.model) {
    options.modelId = null;
    options.configOptions = [['model', chosen.model]];
    if (chosen.effort) {
      options.configOptions.push(['thought_level', chosen.effort]);
    }
  }
  if (agentKey === 'cursor') {
    options.modelId = null;
    options.configOptions = cursorConfigOptions(chosen);
  }
  return options;
}

// Codex runs as a persistent app-server thread, so its settings resolve to
// protocol values instead of `-c` overrides. Every tier keeps approvals off:
// the sandbox is the boundary, and Relay has no approval UI to answer prompts
// with.
const CODEX_SANDBOXES = {
  'workspace-write': 'workspace-write',
  'read-only': 'read-only',
  'full-access': 'danger-full-access',
};

function codexSessionOptions(settings) {
  const groups = groupsFor('codex', settings);
  const chosen = settingsForGroups('codex', settings || {}, groups);
  return {
    model: groups.selectedModel?.args?.[1] || chosen.model || null,
    effort: chosen.effort || null,
    sandbox: CODEX_SANDBOXES[chosen.permission] || 'workspace-write',
    approvalPolicy: 'never',
    serviceTier: groups.fast.find((option) => option.id === chosen.fast).serviceTier,
    // Only reachable if codex asks anyway; the unsandboxed tiers say yes.
    approve: chosen.permission === 'full-access',
  };
}

module.exports = {
  CLI,
  describeAgent,
  normalizeSettings,
  claudePlanChoices,
  claudeSdkOptions,
  acpSessionOptions,
  codexSessionOptions,
};
