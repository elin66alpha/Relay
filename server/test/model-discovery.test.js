'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Must be set before the module loads, which is when it opens the store.
const reportedFile = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'relay-reported-models-')),
  'reported-models.json',
);
process.env.RELAY_REPORTED_MODELS_FILE = reportedFile;

const {
  discoverModels,
  hermesModelOptions,
  parseClaudeCatalog,
  parseCodexCatalog,
  setCodexCatalog,
  parseOpenCodeModels,
  parseAgyModels,
  recordCursorCatalog,
  recordReportedModels,
} = require('../lib/model-discovery');

test('OpenCode lists every provider/model line and Hermes its configured model', () => {
  const opencode = parseOpenCodeModels(
    'opencode/big-pickle\nmyapi/gpt-x\nopenrouter/anthropic/claude-x\n' +
      'Warning: something\nopencode/big-pickle\n/bad\n',
  );
  assert.deepEqual(opencode, [
    { id: 'opencode/big-pickle', label: 'big-pickle', description: 'opencode' },
    { id: 'myapi/gpt-x', label: 'gpt-x', description: 'myapi' },
    {
      id: 'openrouter/anthropic/claude-x',
      label: 'anthropic/claude-x',
      description: 'openrouter',
    },
  ]);
  recordReportedModels('opencode', opencode);
  recordReportedModels('opencode', []);
  assert.deepEqual(discoverModels('opencode'), opencode, 'an empty answer keeps the list');

  assert.deepEqual(hermesModelOptions('deepseek-v4-flash\n', 'deepseek'), [
    { id: 'default', label: 'deepseek-v4-flash', description: 'deepseek' },
  ]);
  assert.deepEqual(hermesModelOptions('', 'deepseek'), []);
});

test('Claude lists each model once under its full id, with what it supports', () => {
  const all = { supportsEffort: true, supportsAutoMode: true, supportedEffortLevels: ['low', 'xhigh'] };
  const rows = [
    { value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default (recommended)', ...all },
    { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6', ...all },
    { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable', ...all, supportsFastMode: true },
    { value: 'claude-haiku-4-5', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5' },
    { value: 'custom/model', displayName: 'My gateway model', ...all },
    null,
  ];
  const efforts = [{ id: 'low', label: 'Low' }, { id: 'xhigh', label: 'Extra high' }];
  assert.deepEqual(parseClaudeCatalog({ models: rows, fastOff: 'extra_usage_disabled' }), [
    { id: 'claude-opus-5-6', label: 'Opus 5.6', auto: true, efforts, noFast: 'model' },
    { id: 'claude-fable-5-2', label: 'Fable 5.2', auto: true, efforts, noFast: 'extra_usage_disabled' },
    { id: 'claude-haiku-4-5', label: 'Haiku 4.5', auto: false, efforts: [], noFast: 'model' },
    { id: 'custom/model', label: 'My gateway model', auto: true, efforts, noFast: 'model' },
  ]);
  // A check that did not finish says nothing about the account.
  assert.equal(parseClaudeCatalog({ models: rows, fastOff: 'pending' })[1].noFast, undefined);
  // A CLI that reports neither leaves both open.
  assert.deepEqual(parseClaudeCatalog({ models: [{ value: 'claude-opus-4-1' }] }), [
    { id: 'claude-opus-4-1', label: 'Opus 4.1', auto: false },
  ]);
  assert.deepEqual(parseClaudeCatalog({}), []);
});

test('Cursor catalog keeps model, effort and fast, and survives on disk', () => {
  assert.equal(discoverModels('cursor'), null, 'nothing recorded yet');
  const select = (id, category, currentValue, values) => ({
    id,
    category,
    type: 'select',
    currentValue,
    options: values.map((value) => ({ value, name: value.toUpperCase() })),
  });
  recordCursorCatalog([
    { value: 'default', name: 'Auto', configOptions: [] },
    {
      value: 'claude-opus-5',
      name: ' Claude Opus 5 ',
      configOptions: [
        select('thinking', 'thought_level', 'true', ['false', 'true']),
        select('context', 'model_config', '300k', ['300k', '1m']),
        select('effort', 'thought_level', 'high', ['low', 'high']),
        select('fast', 'model_config', 'false', ['false', 'true']),
      ],
    },
    { value: 'claude-opus-5', name: 'duplicate' },
    { value: 'has space', name: 'rejected' },
    { value: 'gpt-5-mini' },
  ]);
  const expected = [
    { id: 'default', label: 'Auto' },
    {
      id: 'claude-opus-5',
      label: 'Claude Opus 5',
      effortOption: 'effort',
      efforts: [
        { id: 'low', label: 'LOW' },
        { id: 'high', label: 'HIGH' },
      ],
      defaultEffort: 'high',
      fast: true,
    },
    { id: 'gpt-5-mini', label: 'gpt-5-mini' },
  ];
  assert.deepEqual(discoverModels('cursor'), expected);
  assert.deepEqual(JSON.parse(fs.readFileSync(reportedFile, 'utf8')).cursor, expected);
  recordCursorCatalog([]);
  assert.deepEqual(discoverModels('cursor'), expected, 'an empty answer keeps the list');
  assert.equal(discoverModels('hermes'), null);
});

test('Codex model/list controls each model’s speed and is replaced on a workspace change', (t) => {
  const { describeAgent, normalizeSettings, codexSessionOptions } = require('../lib/agent-options');
  t.after(() => setCodexCatalog(null));
  setCodexCatalog({ data: [
    {
      id: 'full', model: 'gpt-full', defaultServiceTier: 'priority',
      serviceTiers: [{ id: 'priority' }, { id: 'ultrafast' }, null, { id: 'invalid' }],
    },
    { id: 'standard', serviceTiers: [], additionalSpeedTiers: ['fast'] },
    { id: 'legacy', additionalSpeedTiers: ['fast'] },
    { id: 'bundled', service_tiers: [{ id: 'priority' }] },
  ] });
  const catalog = describeAgent('codex');
  const speeds = (id) => catalog.speedByModel[id].map((option) => option.id);
  assert.deepEqual(speeds('full'), ['off', 'on', 'ultrafast']);
  assert.deepEqual(speeds('standard'), ['off']);
  assert.deepEqual(speeds('legacy'), ['off', 'on']);
  assert.deepEqual(speeds('bundled'), ['off', 'on']);
  const tier = (model, fast) => codexSessionOptions({ model, fast }).serviceTier;
  assert.equal(tier('full'), 'default');
  assert.equal(tier('full', 'on'), 'priority');
  assert.equal(tier('full', 'ultrafast'), 'ultrafast');
  assert.equal(tier('full', 'invalid'), 'default');
  assert.equal(codexSessionOptions({ model: 'full' }).model, 'gpt-full');
  assert.equal(tier('standard', 'on'), 'default');
  assert.equal(tier('legacy', 'on'), 'fast');
  assert.equal(tier('bundled', 'ultrafast'), 'default');
  assert.equal(tier('bundled', 'on'), 'priority');

  setCodexCatalog({ data: [{ id: 'full', serviceTiers: [] }] });
  assert.equal(normalizeSettings('codex', { model: 'full', fast: 'ultrafast' }).fast, 'off');
  assert.equal(tier('full', 'on'), 'default');
});

test('parseCodexCatalog keeps visible models and their ordered effort metadata', () => {
  const models = parseCodexCatalog({
    models: [
      {
        slug: 'gpt-next-lite',
        display_name: 'GPT Next Lite',
        description: 'Fast model',
        visibility: 'list',
        supported_in_api: true,
        priority: 20,
        default_reasoning_level: 'medium',
        supported_reasoning_levels: [
          { effort: 'low', description: 'Fast' },
          { effort: 'medium', description: 'Balanced' },
        ],
      },
      {
        slug: 'gpt-next',
        display_name: 'GPT Next',
        description: 'Frontier model',
        visibility: 'list',
        supported_in_api: true,
        priority: 1,
        default_reasoning_level: 'low',
        supported_reasoning_levels: [
          { effort: 'low', description: 'Fast' },
          { effort: 'xhigh', description: 'Deep' },
          { effort: 'ultra', description: 'Delegates automatically' },
        ],
      },
      {
        slug: 'internal-review',
        display_name: 'Internal Review',
        visibility: 'hide',
        priority: 0,
        supported_reasoning_levels: [{ effort: 'high' }],
      },
    ],
  });

  assert.deepEqual(
    models.map((model) => model.id),
    ['gpt-next', 'gpt-next-lite'],
  );
  assert.deepEqual(models[0], {
    id: 'gpt-next',
    label: 'GPT Next',
    description: 'Frontier model',
    args: ['-m', 'gpt-next'],
    efforts: [
      {
        id: 'low',
        label: 'Low',
        description: 'Fast',
        args: ['-c', 'model_reasoning_effort=low'],
      },
      {
        id: 'xhigh',
        label: 'Extra high',
        description: 'Deep',
        args: ['-c', 'model_reasoning_effort=xhigh'],
      },
      {
        id: 'ultra',
        label: 'Ultra',
        description: 'Delegates automatically',
        args: ['-c', 'model_reasoning_effort=ultra'],
      },
    ],
    defaultEffort: 'low',
  });
});

test('parseCodexCatalog accepts app-server model/list field names', () => {
  const models = parseCodexCatalog({
    data: [
      {
        id: 'catalog-id',
        model: 'gpt-app-server',
        displayName: 'GPT App Server',
        description: 'From model/list',
        hidden: false,
        isDefault: true,
        defaultReasoningEffort: 'max',
        supportedReasoningEfforts: [
          { reasoningEffort: 'high', description: 'Deep' },
          { reasoningEffort: 'max', description: 'Deepest' },
        ],
      },
    ],
  });

  assert.equal(models[0].id, 'catalog-id');
  assert.deepEqual(models[0].args, ['-m', 'gpt-app-server']);
  assert.equal(models[0].defaultEffort, 'max');
  assert.deepEqual(
    models[0].efforts.map((effort) => effort.id),
    ['high', 'max'],
  );
});

test('parseCodexCatalog rejects malformed, hidden, duplicate, and unsafe entries', () => {
  assert.deepEqual(parseCodexCatalog('{not json'), []);
  const models = parseCodexCatalog({
    models: [
      { slug: 'safe', visibility: 'list', supported_reasoning_levels: [] },
      { slug: 'safe', visibility: 'list', supported_reasoning_levels: [] },
      { slug: '--model', visibility: 'list', supported_reasoning_levels: [] },
      {
        slug: 'no-api',
        visibility: 'list',
        supported_in_api: false,
        supported_reasoning_levels: [],
      },
      {
        slug: 'safe-two',
        visibility: 'list',
        default_reasoning_level: 'forged effort',
        supported_reasoning_levels: [
          { effort: 'medium' },
          { effort: 'medium' },
          { effort: 'bad effort' },
        ],
      },
    ],
  });

  assert.deepEqual(models.map((model) => model.id), [
    'safe',
    'no-api',
    'safe-two',
  ]);
  assert.deepEqual(
    models[2].efforts.map((effort) => effort.id),
    ['medium'],
  );
  assert.equal(models[2].defaultEffort, 'medium');
});

test('Antigravity model ids remain intact and progress lines are ignored', () => {
  assert.deepEqual(parseAgyModels('Fetching available models...\nclaude-high\tClaude (High)\nclaude-high\tClaude (High)\ninvalid id\tBad\n'),
    [{ id: 'claude-high', label: 'Claude (High)' }]);
});

test('Antigravity groups effort variants and migrates old saved selections', () => {
  const models = parseAgyModels('sonnet-high\tSonnet (High)\nsonnet-low\tSonnet (Low)\nsonnet-medium\tSonnet (Medium)\ngpt-medium\tGPT (Medium)');
  assert.equal(models.length, 2);
  assert.equal(models[0].id, 'sonnet');
  assert.equal(models[0].label, 'Sonnet');
  assert.deepEqual(models[0].efforts.map((e) => e.id), ['low', 'medium', 'high']);
  assert.equal(models[1].id, 'gpt-medium');
  recordReportedModels('agy', models);
  const { normalizeSettings, acpSessionOptions } = require('../lib/agent-options');
  assert.deepEqual(normalizeSettings('agy', { model: 'sonnet-high' }),
    { model: 'sonnet', effort: 'high', permission: 'cautious' });
  const options = acpSessionOptions('agy', { model: 'sonnet', effort: 'low' });
  assert.equal(options.modelId, null);
  assert.deepEqual(options.configOptions, [['model', 'sonnet'], ['thought_level', 'low']]);
  const singleVariant = acpSessionOptions('agy', { model: 'gpt-medium' });
  assert.equal(singleVariant.modelId, null);
  assert.deepEqual(singleVariant.configOptions, [['model', 'gpt-medium']]);
});
