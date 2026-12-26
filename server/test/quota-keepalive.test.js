'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const fs = require('node:fs');
const path = require('node:path');

const {
  planKeepalive,
  startCodexQuotaKeepalive,
} = require('../lib/quota-keepalive');
const { createQuotaWatch } = require('../lib/quota-watch');

const NOW = Date.parse('2026-07-26T04:00:00.000Z');

test('wakes shortly before a running window lapses', () => {
  const plan = planKeepalive({
    usage: { resetsAt: '2026-07-26T06:00:00.000Z', stale: false },
    now: NOW,
    nextPrimeAllowedAt: 0,
  });
  assert.equal(plan.action, 'wait');
  assert.equal(plan.waitMs, 2 * 60 * 60 * 1000 - 120_000);
});

test('waits until just after the window lapses once close to it', () => {
  const plan = planKeepalive({
    usage: { resetsAt: '2026-07-26T04:02:00.000Z', stale: false },
    now: NOW,
    nextPrimeAllowedAt: 0,
  });
  assert.equal(plan.action, 'wait');
  assert.equal(plan.waitMs, 120_000 + 30_000);
});

test('only re-reads slowly when the keepalive is off', () => {
  const plan = planKeepalive({
    usage: { resetsAt: null, stale: false },
    now: NOW,
    nextPrimeAllowedAt: 0,
    canPrime: false,
  });
  assert.equal(plan.action, 'wait');
  assert.equal(plan.waitMs, 900_000);
});

test('pings when the window is idle', () => {
  const plan = planKeepalive({
    usage: { resetsAt: null, stale: false },
    now: NOW,
    nextPrimeAllowedAt: 0,
  });
  assert.equal(plan.action, 'prime');
});

test('pings when the reported reset moment has already passed', () => {
  const plan = planKeepalive({
    usage: { resetsAt: '2026-07-26T03:59:00.000Z', stale: false },
    now: NOW,
    nextPrimeAllowedAt: 0,
  });
  assert.equal(plan.action, 'prime');
});

test('never pings on stale usage data', () => {
  const plan = planKeepalive({
    usage: { resetsAt: null, stale: true },
    now: NOW,
    nextPrimeAllowedAt: 0,
  });
  assert.equal(plan.action, 'wait');
});

test('respects the minimum interval between two pings', () => {
  const plan = planKeepalive({
    usage: { resetsAt: null, stale: false },
    now: NOW,
    nextPrimeAllowedAt: NOW + 300_000,
  });
  assert.equal(plan.action, 'wait');
  assert.equal(plan.waitMs, 300_000);
});

test('clamps an implausibly distant reset to the maximum sleep', () => {
  const plan = planKeepalive({
    usage: { resetsAt: '2027-01-01T00:00:00.000Z', stale: false },
    now: NOW,
    nextPrimeAllowedAt: 0,
  });
  assert.equal(plan.action, 'wait');
  assert.equal(plan.waitMs, 6 * 60 * 60 * 1000);
});

test('reset watch reports a drop between two readings', async (t) => {
  const name = `test-${process.pid}`;
  const stateFile = path.join(__dirname, '..', `quota-state-${name}.json`);
  t.after(() => fs.rmSync(stateFile, { force: true }));
  t.mock.method(console, 'log', () => {});
  const resets = [];
  const watch = createQuotaWatch({
    name,
    onReset: async (message, info) => resets.push(info),
  });
  await watch.observe('codex', { utilization: 40, resetsAt: '2026-07-26T04:02:00.000Z' });
  await watch.observe('codex', { utilization: 0, resetsAt: '2026-07-26T09:02:00.000Z' });
  await watch.observe('codex', { utilization: 0, resetsAt: '2026-07-26T09:02:00.000Z' });
  assert.equal(resets.length, 1);
  assert.equal(resets[0].key, 'codex');
  assert.equal(resets[0].prev, 40);
});

test('Codex keepalive feeds a running window to the watch without priming', async (t) => {
  t.mock.method(console, 'log', () => {});
  const seen = [];
  let primes = 0;
  const keepalive = startCodexQuotaKeepalive({
    readUsage: async () => ({
      utilization: 12,
      resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
      stale: false,
    }),
    prime: async () => {
      primes += 1;
    },
    onUsage: async (usage) => seen.push(usage.utilization),
  });
  await new Promise(setImmediate);
  keepalive.stop();
  assert.deepEqual(seen, [12]);
  assert.equal(primes, 0);
});

test('keepalive doubles the gap after a ping that starts no window', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  let primes = 0;
  const keepalive = startCodexQuotaKeepalive({
    readUsage: async () => ({ utilization: 0, resetsAt: null, stale: false }),
    prime: async () => {
      primes += 1;
      return { status: 200 };
    },
    invalidate: () => {},
  });
  // Without the doubling this would ping at 0, 10, 20 and 30 minutes.
  for (let s = 0; s < 31 * 60; s += 15) {
    await new Promise(setImmediate);
    t.mock.timers.tick(15_000);
  }
  await new Promise(setImmediate);
  keepalive.stop();
  assert.equal(primes, 3);
});

test('a workspace switch retires the previous Codex keepalive and reset baseline', async (t) => {
  const name = `switch-${process.pid}`;
  t.after(() => fs.rmSync(path.join(__dirname, '..', `quota-state-${name}.json`), { force: true }));
  t.mock.method(console, 'log', () => {});
  const resets = [];
  const watch = createQuotaWatch({ name, onReset: async (_message, info) => resets.push(info.prev) });
  await watch.observe('codex', { utilization: 80 });
  let finish;
  let reads = 0;
  let primes = 0;
  const keepalive = startCodexQuotaKeepalive({
    readUsage: () => ++reads === 1
      ? new Promise((resolve) => { finish = resolve; })
      : { utilization: 20, resetsAt: new Date(Date.now() + 90000).toISOString() },
    prime: async () => { primes += 1; },
    onUsage: (usage) => watch.observe('codex', usage),
  });
  t.after(() => keepalive.stop());
  watch.reset('codex');
  keepalive.restart();
  finish({ utilization: 0 });
  await new Promise(setImmediate);
  assert.equal(reads, 2);
  assert.equal(primes, 0);
  assert.deepEqual(resets, []);
  await watch.observe('codex', { utilization: 0 });
  assert.deepEqual(resets, [20]);
});

test('a blocked Codex reading cannot trigger a reset or scheduled send', async () => {
  const calls = [];
  const service = startCodexQuotaKeepalive({
    readUsage: async () => ({ utilization: 0, canPrime: false }),
    prime: async () => calls.push('prime'),
    onUsage: async () => calls.push('reset'),
  });
  await new Promise(setImmediate);
  service.stop();
  assert.deepEqual(calls, []);
});
