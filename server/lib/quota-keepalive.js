'use strict';

const {
  getClaudeUsage,
  getCodexUsage,
  invalidateUsageCache,
  primeClaudeSession,
  primeCodexSession,
} = require('./usage');

// Restart the window a little after it lapses so the usage API has already
// rolled over when we ping.
const GRACE_MS = parseInt(process.env.CLAUDE_KEEPALIVE_GRACE_MS || '30000', 10);
// How long to wait before re-reading usage to confirm a ping started a window.
const VERIFY_MS = parseInt(process.env.CLAUDE_KEEPALIVE_VERIFY_MS || '30000', 10);
// Floor between two pings. Guards against hammering the API if a ping somehow
// does not open a window (wrong account, plan without a five-hour window).
const MIN_PRIME_INTERVAL_MS = parseInt(
  process.env.CLAUDE_KEEPALIVE_MIN_INTERVAL_MS || '600000',
  10,
);
const ERROR_RETRY_MS = parseInt(
  process.env.CLAUDE_KEEPALIVE_ERROR_RETRY_MS || '900000',
  10,
);
// One read this long before the reset records how much of the window was used,
// so the reset watch can report the drop without polling all window long.
const PRE_RESET_MS = 120_000;
const MIN_WAIT_MS = 15_000;
const MAX_WAIT_MS = 6 * 60 * 60 * 1000;

function clampWait(ms) {
  if (!Number.isFinite(ms)) return ERROR_RETRY_MS;
  return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, Math.round(ms)));
}

// Pure scheduling decision, split out so the loop stays trivially testable.
// `usage` is the normalized { resetsAt, stale } view of a five-hour block.
// `canPrime` is false when the source's keepalive is off and only the reset
// watch runs.
function planKeepalive({ usage, now, nextPrimeAllowedAt, canPrime = true }) {
  const resetsAt = usage && usage.resetsAt ? Date.parse(usage.resetsAt) : NaN;
  if (Number.isFinite(resetsAt) && resetsAt > now) {
    // Window is running: wake once shortly before it lapses, then just after.
    const untilReset = resetsAt - now;
    if (untilReset > PRE_RESET_MS + MIN_WAIT_MS) {
      return { action: 'wait', waitMs: clampWait(untilReset - PRE_RESET_MS) };
    }
    return { action: 'wait', waitMs: clampWait(untilReset + GRACE_MS) };
  }
  if (usage && usage.stale) {
    // A cached value whose source is unreachable says nothing about the live
    // window; re-read rather than send a turn the user did not ask for.
    return { action: 'wait', waitMs: clampWait(VERIFY_MS) };
  }
  if (!canPrime) {
    // shortcut: with the keepalive off nothing signals a user-started window, so re-read slowly; push from the turn path if this matters.
    return { action: 'wait', waitMs: clampWait(ERROR_RETRY_MS) };
  }
  if (now < nextPrimeAllowedAt) {
    return { action: 'wait', waitMs: clampWait(nextPrimeAllowedAt - now) };
  }
  return { action: 'prime', waitMs: clampWait(VERIFY_MS) };
}

function fiveHourView(data, stale) {
  const block = (data && data.five_hour) || {};
  return {
    utilization: block.utilization,
    resetsAt: block.resets_at || null,
    stale: !!stale,
  };
}

// One loop per source: sleeps until its five-hour window lapses, restarts it
// with `prime`, and hands every live reading to `onUsage` (the reset watch).
function startQuotaKeepalive({ key, readUsage, prime, invalidate, onUsage }) {
  let timer = null;
  let stopped = false;
  let generation = 0;
  let nextPrimeAllowedAt = 0;
  // Pings since a window was last seen running; each one doubles the floor.
  let idlePrimes = 0;
  let lastFailure = null;

  async function tick() {
    const current = generation;
    let waitMs;
    try {
      const usage = await readUsage();
      if (current !== generation) return;
      const plan = planKeepalive({
        usage,
        now: Date.now(),
        nextPrimeAllowedAt,
        canPrime: !!prime && usage.canPrime !== false,
      });
      waitMs = plan.waitMs;
      lastFailure = null;
      if (usage.resetsAt && Date.parse(usage.resetsAt) > Date.now()) idlePrimes = 0;
      if (plan.action === 'prime') {
        if (idlePrimes > 0) {
          console.warn(`[quota:${key}] the last keepalive ping did not start a window`);
        }
        nextPrimeAllowedAt =
          Date.now() + Math.min(MAX_WAIT_MS, MIN_PRIME_INTERVAL_MS * 2 ** idlePrimes);
        idlePrimes += 1;
        const result = await prime();
        if (current !== generation) return;
        invalidate();
        console.log(
          `[quota:${key}] keepalive ping sent (HTTP ${result && result.status}); ` +
            'five-hour window restarted',
        );
      } else if (onUsage && !usage.stale && usage.canPrime !== false) {
        // An idle reading right before a ping would report "send a message to
        // start the window"; the verify read after the ping reports instead.
        await onUsage(usage);
      }
    } catch (err) {
      if (current !== generation) return;
      if (err.message !== lastFailure) {
        console.warn(`[quota:${key}] keepalive failed: ${err.message}`);
      }
      lastFailure = err.message;
      waitMs = ERROR_RETRY_MS;
    }
    if (current !== generation) return;
    timer = setTimeout(tick, clampWait(waitMs));
    if (timer.unref) timer.unref();
  }

  console.log(
    prime
      ? `[quota:${key}] five-hour keepalive started; a minimal request restarts ` +
          'the window whenever it lapses'
      : `[quota:${key}] five-hour reset watch started (keepalive off)`,
  );
  tick();

  return {
    restart() {
      // A new workspace has its own reset time and keepalive budget.
      if (stopped) return;
      generation += 1;
      if (timer) clearTimeout(timer);
      nextPrimeAllowedAt = 0;
      idlePrimes = 0;
      lastFailure = null;
      tick();
    },
    stop() {
      stopped = true;
      generation += 1;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

// Claude's usage read is free, so its keepalive sends a separate one-token turn.
// `prime: null` keeps only the reset watch.
function startClaudeQuotaKeepalive({
  readUsage = async () => {
    const report = await getClaudeUsage();
    return fiveHourView(report.data, report.stale);
  },
  prime = primeClaudeSession,
  invalidate = () => invalidateUsageCache('claude'),
  onUsage,
} = {}) {
  return startQuotaKeepalive({ key: 'claude', readUsage, prime, invalidate, onUsage });
}

// Codex works like Claude: a free usage read, and a minimal turn read to the
// end when the window is idle.
function startCodexQuotaKeepalive({
  readUsage = async () => {
    const data = await getCodexUsage();
    const usage = fiveHourView(data, data.stale);
    // A missing or unfamiliar window isn't evidence of an idle five-hour pool.
    usage.canPrime = usage.utilization != null && data.canPrime !== false;
    return usage;
  },
  prime = primeCodexSession,
  invalidate = () => invalidateUsageCache('codex'),
  onUsage,
} = {}) {
  return startQuotaKeepalive({ key: 'codex', readUsage, prime, invalidate, onUsage });
}

module.exports = {
  startClaudeQuotaKeepalive,
  startCodexQuotaKeepalive,
  planKeepalive,
};
