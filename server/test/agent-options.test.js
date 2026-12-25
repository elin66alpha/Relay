'use strict';

// Pin to the static catalog so the assertions don't depend on a live CLI's
// discovered model list. Must be set before the module is required (the
// discovery module reads this flag at load time).
process.env.RELAY_MODEL_DISCOVERY = '0';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const {
  normalizeSettings,
  describeAgent,
  acpSessionOptions,
  claudePlanChoices,
  claudeSdkOptions,
  codexSessionOptions,
} = require('../lib/agent-options');

test('Codex static fallback keeps effort choices valid for its pinned models', () => {
  assert.deepEqual(describeAgent('codex').defaults, {
    effort: 'medium',
    permission: 'workspace-write',
    fast: 'off',
    model: 'gpt-5.5',
  });
  const codex = describeAgent('codex');
  assert.deepEqual(codex.effort.map((option) => option.id), [
    'low',
    'medium',
    'high',
    'xhigh',
  ]);
  assert.equal(codex.effortByModel['gpt-5.4'].some((option) => option.id === 'minimal'), false);
});

test('Codex permissions list full access once', () => {
  assert.deepEqual(describeAgent('codex').permission.map((option) => option.id), [
    'workspace-write',
    'read-only',
    'full-access',
  ]);
});

test('Codex legacy bypass settings retain full access without changing other agents', () => {
  assert.equal(normalizeSettings('codex', { permission: 'bypass' }).permission, 'full-access');
  const fullAccess = codexSessionOptions({ permission: 'full-access' });
  assert.deepEqual(codexSessionOptions({ permission: 'bypass' }), fullAccess);
  assert.equal(fullAccess.sandbox, 'danger-full-access');
  assert.equal(fullAccess.approvalPolicy, 'never');
  assert.equal(fullAccess.approve, true);
  for (const agent of ['claude', 'cursor', 'opencode']) {
    assert.equal(normalizeSettings(agent, { permission: 'bypass' }).permission, 'bypass');
  }
});

// --- acpSessionOptions ------------------------------------------------------
// opencode and hermes run as persistent ACP sessions, so their settings are
// resolved into protocol values.

test('acpSessionOptions resolves opencode defaults to a model and auto-approval', () => {
  assert.deepEqual(acpSessionOptions('opencode', {}), {
    modelId: 'opencode/big-pickle',
    // opencode has no session mode matching its tiers.
    modeId: null,
    approve: true,
  });
  assert.deepEqual(
    acpSessionOptions('opencode', { model: 'opencode/gone-free', permission: 'ask' }),
    { modelId: 'opencode/big-pickle', modeId: null, approve: false },
    'a model the catalog no longer lists falls back to the default',
  );
});

test('acpSessionOptions maps hermes tiers to session modes', () => {
  // yolo is the default tier: auto-approve, and the matching hermes mode.
  assert.deepEqual(acpSessionOptions('hermes', {}), {
    modelId: null,
    modeId: 'dont_ask',
    approve: true,
  });
  assert.deepEqual(acpSessionOptions('hermes', { permission: 'cautious' }), {
    modelId: null,
    modeId: 'default',
    approve: false,
  });
});

test('cursor defaults to Auto and full auto, and maps tiers to its ACP modes', () => {
  assert.deepEqual(acpSessionOptions('cursor', {}), {
    modelId: null,
    modeId: 'agent',
    approve: true,
    configOptions: [['model', 'default']],
  });
  assert.equal(acpSessionOptions('cursor', { permission: 'plan' }).modeId, 'plan');
  assert.equal(acpSessionOptions('cursor', { permission: 'plan' }).approve, false);
  // An id the catalog does not list (here, an id from an older build) falls back.
  assert.deepEqual(
    normalizeSettings('cursor', { model: 'default[]', permission: 'ask' }),
    { model: 'default', permission: 'ask', fast: 'off' },
  );
});

test('acpSessionOptions translates a pinned hermes model id to ACP form', () => {
  // Hermes has no built-in catalog, so models-extra.json is the only way to
  // pin one — and it is written in the CLI's `provider/model` form.
  const extraFile = path.join(__dirname, '..', 'models-extra.json');
  const had = fs.existsSync(extraFile);
  const backup = had ? fs.readFileSync(extraFile) : null;
  try {
    fs.writeFileSync(
      extraFile,
      JSON.stringify({ hermes: [{ id: 'anthropic/claude-sonnet-4' }] }),
    );
    assert.equal(
      acpSessionOptions('hermes', { model: 'anthropic/claude-sonnet-4' }).modelId,
      'anthropic:claude-sonnet-4',
    );
  } finally {
    if (had) fs.writeFileSync(extraFile, backup);
    else fs.rmSync(extraFile, { force: true });
  }
  // opencode ids are already ACP ids and must not be rewritten.
  assert.equal(
    acpSessionOptions('opencode', { model: 'opencode/big-pickle' }).modelId,
    'opencode/big-pickle',
  );
});

// --- normalizeSettings ------------------------------------------------------

test('normalizeSettings keeps valid ids and repairs invalid ones to defaults', () => {
  assert.deepEqual(
    normalizeSettings('claude', { model: 'bogus', effort: 'low', permission: 'plan' }),
    { model: 'claude-opus-5-6', effort: 'low', permission: 'plan', fast: 'off', ultracode: 'off' },
  );
});

test('a new Claude chat starts on full bypass at medium effort', () => {
  const { effort, permission } = describeAgent('claude').defaults;
  assert.deepEqual({ effort, permission }, { effort: 'medium', permission: 'bypass' });
  const options = claudeSdkOptions({});
  assert.equal(options.permissionMode, 'bypassPermissions');
  assert.equal(options.allowDangerouslySkipPermissions, true);
  assert.equal(claudeSdkOptions({ permission: 'auto' }).permissionMode, 'auto');
  assert.equal(claudeSdkOptions({ permission: 'auto' }).allowDangerouslySkipPermissions, undefined);
});

test('normalizeSettings drops groups an agent does not support', () => {
  // Hermes pins its model in host config and has no reasoning-effort flag, so
  // only the permission tier survives normalization.
  const out = normalizeSettings('hermes', {
    model: 'whatever',
    effort: 'high',
    permission: 'yolo',
  });
  assert.equal('model' in out, false);
  assert.equal('effort' in out, false);
  assert.equal(out.permission, 'yolo');
});

// --- describeAgent ----------------------------------------------------------

test('describeAgent advertises supported groups', () => {
  const claude = describeAgent('claude');
  assert.deepEqual(claude.supports, {
    model: true,
    effort: true,
    permission: true,
    fast: true,
    ultracode: true,
  });
  for (const group of ['model', 'effort', 'permission', 'fast', 'ultracode']) {
    for (const option of claude[group]) {
      assert.ok(typeof option.id === 'string' && option.id.length > 0);
    }
  }

  const hermes = describeAgent('hermes');
  assert.deepEqual(hermes.supports, {
    model: false,
    effort: false,
    permission: true,
    fast: false,
    ultracode: false,
  });
});

test('fast mode is explicit and limited to Claude Code and Codex', () => {
  assert.equal(claudeSdkOptions({ fast: 'on' }).settings.fastMode, true);
  assert.equal(claudeSdkOptions({ fast: 'off' }).settings.fastMode, false);
  assert.equal(codexSessionOptions({ fast: 'on' }).serviceTier, 'fast');
  assert.equal(codexSessionOptions({ fast: 'off' }).serviceTier, 'default');
  assert.equal(normalizeSettings('opencode', { fast: 'on' }).fast, undefined);
});

test('Ultracode turns workflows on and lets only the accept-edits tier start one', () => {
  const off = claudeSdkOptions({ permission: 'acceptEdits' });
  assert.deepEqual(off.settings, { fastMode: false, ultracode: false });
  assert.equal(off.allowedTools, undefined);

  // It sits beside the effort level instead of replacing it.
  const on = claudeSdkOptions({ ultracode: 'on', effort: 'low', permission: 'acceptEdits' });
  assert.equal(on.effort, 'low');
  assert.deepEqual(on.settings, { fastMode: false, ultracode: true, enableWorkflows: true });
  assert.deepEqual(on.allowedTools, ['Workflow']);

  // Plan stays read-only: nothing is approved ahead for it.
  assert.equal(claudeSdkOptions({ ultracode: 'on', permission: 'plan' }).allowedTools, undefined);
  assert.equal(normalizeSettings('codex', { ultracode: 'on' }).ultracode, undefined);
});

test('an isolated install offers no tier that approves everything or runs unsandboxed', () => {
  const prev = process.env.RELAY_WORKSPACE_ROOT;
  process.env.RELAY_WORKSPACE_ROOT = path.resolve(__dirname);
  try {
    const expected = {
      claude: ['acceptEdits', 'plan'],
      codex: ['workspace-write', 'read-only'],
      cursor: ['plan', 'ask'],
      opencode: ['ask'],
      agy: ['cautious'],
      hermes: ['cautious'],
    };
    for (const [agent, tiers] of Object.entries(expected)) {
      const described = describeAgent(agent);
      assert.deepEqual(described.permission.map((tier) => tier.id), tiers, agent);
      assert.equal(described.defaults.permission, tiers[0], agent);
    }
    // A choice stored before the install was isolated falls back to a confined tier.
    for (const permission of ['bypass', 'auto']) {
      assert.equal(normalizeSettings('claude', { permission }).permission, 'acceptEdits');
      assert.equal(claudeSdkOptions({ permission }).permissionMode, 'acceptEdits');
    }
    // Nor can an approved plan be carried out on one.
    assert.deepEqual(claudePlanChoices().map((tier) => tier.id), ['acceptEdits']);
    assert.equal(codexSessionOptions({ permission: 'full-access' }).sandbox, 'workspace-write');
    assert.equal(codexSessionOptions({ permission: 'bypass' }).approve, false);
    for (const [agent, permission] of [['opencode', 'bypass'], ['hermes', 'yolo'], ['cursor', 'bypass'], ['agy', 'bypass']]) {
      assert.equal(acpSessionOptions(agent, { permission }).approve, false, agent);
    }
  } finally {
    if (prev === undefined) delete process.env.RELAY_WORKSPACE_ROOT;
    else process.env.RELAY_WORKSPACE_ROOT = prev;
  }
  assert.deepEqual(describeAgent('claude').permission.map((tier) => tier.id), [
    'bypass', 'auto', 'acceptEdits', 'plan',
  ]);
});
