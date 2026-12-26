'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-codex-usage-'));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
process.env.CODEX_HOME = home;
process.env.RELAY_USAGE_CACHE_FILE = path.join(home, 'usage-cache.json');

const {
  buildUsageReport, codexUsageFromRateLimits, configureCodexUsage, getCodexUsage,
  invalidateUsageCache, primeCodexSession, resetCodexUsage,
} = require('../lib/usage');

const now = Math.floor(Date.now() / 1000);
const window = (usedPercent, windowDurationMins, resetsAt) =>
  ({ usedPercent, windowDurationMins, resetsAt });
const snapshot = (used = 20) => ({
  accountId: 'private-account',
  rateLimits: { limitId: 'codex', planType: 'team', primary: window(used, 300, now + 3600) },
});

test('Codex official reads use the active multi-bucket limits once, without leaking identity', async () => {
  const payload = snapshot(81);
  payload.rateLimitsByLimitId = {
    codex: {
      primary: window(0, 300, now + 18000), secondary: window(17, 10080, now + 577000),
      credits: { balance: 'private-credit-data' },
    },
    extra: { limitName: 'Fast', primary: window(35, 300, now + 17000) },
    review: { limitName: 'Review', primary: window(100, 15, now + 700) },
  };
  payload.rateLimitUpsell = { message: 'private-banner-data' };
  let reads = 0;
  configureCodexUsage({ readRateLimits: async () => {
    reads += 1;
    return payload;
  } });
  const [report, raw] = await Promise.all([buildUsageReport({ source: 'codex' }), getCodexUsage()]);
  assert.equal(reads, 1);
  assert.equal(report.agents[0].detail, 'team');
  assert.deepEqual(report.agents[0].quotas.map((q) => [q.label, q.window, q.remainingPercent]), [
    ['5 hour quota', undefined, 100], ['Weekly quota', undefined, 83],
    ['Fast', '5h', 65], ['Review · 15 min', undefined, 0],
  ]);
  assert.equal(raw.five_hour.resets_at, null);
  assert.equal(raw.seven_day.resets_at, new Date((now + 577000) * 1000).toISOString());
  assert.doesNotMatch(JSON.stringify([report, raw]), /private/);
  assert.equal(fs.existsSync(process.env.RELAY_USAGE_CACHE_FILE), false);
});

test('Codex classifies windows by actual duration and retains an explicit spend block', () => {
  const usage = codexUsageFromRateLimits({
    ordinaryUsageAllowed: false,
    rateLimits: { planType: 'free', primary: window(100, 10080, now + 2000) },
  });
  assert.equal(usage.canPrime, false);
  assert.equal(usage.five_hour, undefined);
  assert.equal(usage.seven_day.utilization, 100);
  assert.equal(usage.quotas[0].key, 'seven_day');
});

test('switch drops pending and cached quota, without reusing a previous on-disk account', async () => {
  fs.writeFileSync(process.env.RELAY_USAGE_CACHE_FILE, JSON.stringify({
    codex: { fetchedAt: 'old', value: { plan: 'old' } },
  }));
  let finish;
  let switching = false;
  let reads = 0;
  configureCodexUsage({
    isSwitching: () => switching,
    readRateLimits: () => ++reads === 1
      ? new Promise((resolve) => { finish = resolve; })
      : snapshot(14),
  });
  const old = getCodexUsage();
  switching = true;
  await assert.rejects(getCodexUsage(), /workspace changed/);
  resetCodexUsage();
  switching = false;
  assert.equal((await getCodexUsage()).five_hour.utilization, 14);
  finish(snapshot(99));
  await assert.rejects(old);
  assert.equal((await getCodexUsage()).five_hour.utilization, 14);
  assert.equal(reads, 2);
});

test('RPC policy failures stay private and never retry against a different credential', async (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (message) => warnings.push(message));
  const network = t.mock.method(https, 'request', () => { throw new Error('private'); });
  let fail = false;
  configureCodexUsage({ readRateLimits: async () => {
    if (fail) throw new Error('private@example.com');
    return snapshot();
  } });
  await getCodexUsage();
  fail = true;
  invalidateUsageCache('codex');
  assert.equal((await getCodexUsage()).stale, true);
  resetCodexUsage();
  const report = await buildUsageReport({ source: 'codex' });
  assert.match(report.agents[0].error, /Codex quota unavailable/);
  assert.doesNotMatch(JSON.stringify([report, warnings]), /private/);
  assert.equal(network.mock.callCount(), 0);
});

test('only a missing method uses the legacy endpoint, leaving credential refresh to Codex', async (t) => {
  const auth = path.join(home, 'auth.json');
  function login(token) {
    fs.writeFileSync(auth, JSON.stringify({
      tokens: { access_token: token, account_id: 'active' }, other_sessions: ['preserved'],
    }));
  }
  login('before');
  const calls = [];
  t.mock.method(https, 'request', (url, options, receive) => {
    calls.push([url, options.headers.Authorization]);
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = calls.length === 1 ? 401 : 200;
      receive(res);
      res.emit('data', JSON.stringify({ plan_type: 'plus' }));
      res.emit('end');
    };
    return req;
  });
  configureCodexUsage({
    readRateLimits: async () => { throw Object.assign(new Error(), { rpcCode: -32601 }); },
    refreshAccount: async () => login('after'),
  });
  assert.equal((await getCodexUsage()).plan, 'plus');
  const legacy = 'https://chatgpt.com/backend-api/wham/usage';
  assert.deepEqual(calls, [[legacy, 'Bearer before'], [legacy, 'Bearer after']]);
  assert.deepEqual(JSON.parse(fs.readFileSync(auth)).other_sessions, ['preserved']);

  // The optional billed ping must not use a credential for another workspace.
  configureCodexUsage({ readRateLimits: async () => snapshot() });
  await getCodexUsage();
  await assert.rejects(primeCodexSession(), /workspace changed/);
  assert.equal(calls.length, 2);
});

test('unknown recovery permission blocks automatic usage, with older CLI compatibility', () => {
  const data = snapshot(0);
  assert.equal(codexUsageFromRateLimits(data).canPrime, true);
  assert.equal(codexUsageFromRateLimits({ ...data, ordinaryUsageAllowed: null }).canPrime, false);
  assert.equal(codexUsageFromRateLimits({ ...data, ordinaryUsageAllowed: false }).canPrime, false);
  assert.equal(codexUsageFromRateLimits({ ...data, ordinaryUsageAllowed: true }).canPrime, true);
});
