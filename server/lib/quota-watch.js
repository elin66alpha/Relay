'use strict';

const path = require('path');
const { createJsonStore } = require('./json-store');

const MIN_PREV = 5;
const MIN_DROP = 5;

const SOURCES = {
  claude: { key: 'claude', label: 'Claude Code', labelZh: 'Claude Code' },
  codex: { key: 'codex', label: 'Codex', labelZh: 'Codex' },
};

// Detects five-hour resets from the readings the quota keepalive loops take
// (shortly before and just after each reset); it does no polling of its own.
function createQuotaWatch({ name = 'app', onReset }) {
  const stateFile = path.join(__dirname, '..', `quota-state-${name}.json`);
  const store = createJsonStore(stateFile, { defaultValue: {} });

  function load() {
    const state = store.load();
    return state && typeof state === 'object' ? state : {};
  }

  // `current` is { utilization, resetsAt } from one live usage reading.
  async function observe(key, current) {
    const source = SOURCES[key];
    if (!source || current.utilization == null) return;
    const state = load();
    const prev = state[key];
    // Commit before yielding. An account change can reset this state while a
    // push is in flight, and the old reading must not be written back after it.
    state[key] = current.utilization;
    store.save(state);
    if (
      prev != null &&
      prev >= MIN_PREV &&
      prev - current.utilization >= MIN_DROP
    ) {
      let message =
        `${source.label} 5-hour quota was reset ` +
        `(${Math.round(prev)}% -> ${Math.round(current.utilization)}%).`;
      let messageZh =
        `${source.labelZh} 的 5 小时额度已清零` +
        `（${Math.round(prev)}% -> ${Math.round(current.utilization)}%）。`;
      if (!current.resetsAt) {
        message += '\nThe next 5-hour window starts after sending a message.';
        messageZh += '\n发一条消息后才会开始新的 5 小时计时。';
      }
      try {
        await onReset(message, {
          key: source.key,
          label: source.label,
          labelZh: source.labelZh,
          prev,
          current: current.utilization,
          resetsAt: current.resetsAt,
          messageZh,
        });
        console.log(
          `[quota:${key}] reset notification sent ` +
            `(${Math.round(prev)}% -> ${Math.round(current.utilization)}%)`,
        );
      } catch (err) {
        console.error(`[quota:${key}] notification failed: ${err.message}`);
      }
    }
  }

  function reset(key) {
    const state = load();
    if (!(key in state)) return;
    delete state[key];
    store.save(state);
  }

  return { observe, reset };
}

module.exports = { createQuotaWatch };
