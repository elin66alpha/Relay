'use strict';

const assert = require('node:assert/strict');
const { test, before, beforeEach, after } = require('node:test');
const express = require('express');
const createChatRouter = require('../routes/chat');
const { sessionContextKeyFor, scopeKeyFor } = require('../lib/chat-sessions');

const WORKDIR = '/tmp/chat-route';
const MAX_PROMPT_BYTES = 32;
const agents = {
  claude: { key: 'claude', label: 'Claude Code' },
  codex: { key: 'codex', label: 'Codex' },
};
const sessions = [
  { id: 'default', name: 'Main' },
  { id: 'review', name: 'Review' },
  { id: 'swarm-1', name: 'Swarm: Alpha', kind: 'swarm' },
];
const histories = new Map();
const runCalls = [];
const purgeCalls = [];
// Whether each turn was given the task notifier.
const notifies = [];
const activeRequests = new Map();
const TASKS = [{ id: 't1', description: 'npm run dev' }];
const steered = [];
const interactive = [];
const resolveChatSession = (_contextKey, id) =>
  sessions.find((session) => session.id === (id || 'default'));
let server;
let base;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use(createChatRouter({
    DEFAULT_AGENT: 'claude',
    MAX_PROMPT_BYTES,
    activeRequests,
    agentTasks: () => TASKS,
    steerAgent: (...args) => {
      steered.push(args);
      if (args[0] === 'codex') {
        if (args[2] === 'lost') return Promise.reject(new Error('sensitive details'));
        return Promise.resolve(args[2] === 'accepted');
      }
      return true;
    },
    stopAgentTask: async (agentKey, _scopeKey, taskId) => {
      if (taskId === 'broken') throw new Error('the process is gone');
      return agentKey === 'claude' && taskId === 't1';
    },
    runningScopes: new Set(),
    scopeChains: new Map(),
    normalizeDeviceId: () => '',
    notifyTaskCompletion: () => {},
    getAgent: (key) => agents[key] || null,
    listAgents: () => Object.values(agents),
    requestWorkdir: (req) => req.get('x-workdir'),
    sessionContextKeyFor,
    scopeKeyFor,
    resolveChatSession,
    listChatSessions: () => ({ sessions: sessions.filter((s) => s.kind !== 'swarm') }),
    searchHistory({ workdir, query, includeScope }) {
      const out = [];
      for (const [scopeKey, list] of histories.entries()) {
        const [wd, agentKey, sessionId = 'default'] = scopeKey.split('\0');
        if (wd !== workdir) continue;
        if (includeScope && !includeScope(agentKey, sessionId)) continue;
        for (const m of list) {
          if (String(m.content || '').includes(query)) {
            out.push({ agentKey, sessionId, messageId: m.id });
          }
        }
      }
      return out;
    },
    sessionPayload: (session) => session,
    touchChatSession: () => {},
    agentRequiredOrUnknownError: (key) => ({
      status: 400,
      body: { error: key ? `unknown agent: ${key}` : 'agent is required' },
    }),
    resolveAgentScope(req, res, { agentKey, sessionId, agentError, beforeWorkdir }) {
      const agent = agents[agentKey];
      if (!agent) {
        const { status, body } = agentError(agentKey);
        res.status(status).json(body);
        return null;
      }
      if (beforeWorkdir && !beforeWorkdir()) return null;
      const workdir = req.get('x-workdir');
      const contextKey = sessionContextKeyFor(agentKey, workdir);
      const session = resolveChatSession(contextKey, sessionId);
      return {
        agent, workdir, contextKey, session,
        scopeKey: scopeKeyFor(agentKey, workdir, session.id),
      };
    },
    readHistory: (scopeKey) => histories.get(scopeKey) || [],
    clearHistory: (scopeKey) => histories.delete(scopeKey),
    finalizeStaleStreamingHistory: () => {},
    getSettings: () => ({ model: 'test-model' }),
    contextWindowFor: () => null,
    async purgeSession(scopeKey, options) {
      purgeCalls.push({ scopeKey, ...options });
      return true;
    },
    clearSession() {
      assert.fail('clearing a conversation must purge the CLI transcript');
    },
    agentTurnDependencies: () => ({}),
    backgroundTurnHandler: () => null,
    createChatResponder: ({ res }) => res,
    updateHistoryMessage(scopeKey, id, updater) {
      const list = histories.get(scopeKey) || [];
      const index = list.findIndex((message) => message.id === id);
      list[index] = updater(list[index]);
    },
    async runAgentTurn({ agentKey, prompt, responder, notifyTaskCompletion, ...options }) {
      runCalls.push({ agentKey, prompt });
      interactive.push(options.interactive);
      notifies.push(typeof notifyTaskCompletion === 'function');
      responder.json({ ok: true });
      return prompt === '/compact'
        ? { status: 'done', reply: { message: { context: { used: 9, size: 100 } } } }
        : { status: 'done', reply: { message: {} } };
    },
  }));
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {
  histories.clear();
  runCalls.length = 0;
  purgeCalls.length = 0;
  notifies.length = 0;
});

after(() => {
  if (server) server.close();
});

function api(method, urlPath, body, workdir = WORKDIR) {
  return fetch(`${base}${urlPath}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Workdir': workdir },
    body: body ? JSON.stringify(body) : undefined,
  });
}

test('chat refuses prompts over the UTF-8 byte limit before running an agent', async () => {
  for (const prompt of ['x'.repeat(MAX_PROMPT_BYTES + 1), '你'.repeat(11)]) {
    const response = await api('POST', '/api/chat', { agent: 'claude', prompt });
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), {
      error: 'prompt exceeds the size limit',
      code: 'PROMPT_TOO_LARGE',
    });
  }
  assert.deepEqual(runCalls, []);
});

test('chat accepts the byte limit and defaults a missing agent to Claude', async () => {
  const prompt = 'é'.repeat(MAX_PROMPT_BYTES / 2);
  const response = await api('POST', '/api/chat', { prompt });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(runCalls, [{ agentKey: 'claude', prompt }]);
});

test('history refuses missing and unknown agents', async () => {
  for (const [query, error] of [
    ['', 'agent is required'],
    ['?agent=missing', 'unknown agent: missing'],
  ]) {
    const response = await api('GET', `/api/history${query}`);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error });
  }
});

test('chat refuses an unknown agent without starting a turn', async () => {
  const response = await api('POST', '/api/chat', { agent: 'missing', prompt: 'hello' });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'unknown agent: missing' });
  assert.deepEqual(runCalls, []);
});

test('history belongs to the requested workdir, agent, and session', async () => {
  const scopes = [
    [WORKDIR, 'claude', 'default'],
    [WORKDIR, 'claude', 'review'],
    [WORKDIR, 'codex', 'review'],
    [`${WORKDIR}-other`, 'claude', 'review'],
  ];
  for (const [workdir, agent, sessionId] of scopes) {
    histories.set(scopeKeyFor(agent, workdir, sessionId), [{
      id: `${workdir}-${agent}-${sessionId}`,
      role: 'user',
      content: `hello from ${workdir}/${agent}/${sessionId}`,
    }]);
  }
  for (const [workdir, agent, sessionId] of scopes) {
    const query = sessionId === 'default' ? '' : `&sessionId=${sessionId}`;
    const response = await api('GET', `/api/history?agent=${agent}${query}`, undefined, workdir);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      agent,
      workdir,
      session: resolveChatSession('', sessionId),
      messages: histories.get(scopeKeyFor(agent, workdir, sessionId)),
      contextWindow: null,
      tasks: TASKS,
    });
  }
});

test('history tail returns only the newest messages', async () => {
  const messages = [1, 2, 3].map((n) => ({ id: `m${n}`, role: 'user', content: `${n}` }));
  histories.set(scopeKeyFor('claude', WORKDIR, 'default'), messages);
  for (const [tail, expected] of [['2', messages.slice(-2)], ['0', messages], ['x', messages]]) {
    const response = await api('GET', `/api/history?agent=claude&tail=${tail}`);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).messages, expected, `tail=${tail}`);
  }
});

test('clearing a session purges its CLI transcript and only its scoped history', async () => {
  const target = scopeKeyFor('claude', WORKDIR, 'review');
  const other = scopeKeyFor('claude', WORKDIR, 'default');
  histories.set(target, [{ id: 'review-message' }]);
  histories.set(other, [{ id: 'main-message' }]);

  const response = await api('POST', '/api/session/clear', {
    agent: 'claude', sessionId: 'review',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true, agent: 'claude', workdir: WORKDIR, session: sessions[1], cleared: true,
  });
  assert.deepEqual(purgeCalls, [{ scopeKey: target, agentKey: 'claude', workdir: WORKDIR }]);
  assert.equal(histories.has(target), false);
  assert.deepEqual(histories.get(other), [{ id: 'main-message' }]);
});

test('a compaction moves its context reading onto the latest reply', async () => {
  const scopeKey = scopeKeyFor('claude', WORKDIR, 'default');
  histories.set(scopeKey, [
    { id: 'a', role: 'assistant', metadata: { context: { used: 80, size: 100 } } },
    { id: 'u', role: 'user', metadata: {} },
  ]);
  await api('POST', '/api/chat', { prompt: '/compact', recordHistory: false });
  assert.deepEqual(histories.get(scopeKey)[0].metadata.context, { used: 9, size: 100 });

  histories.get(scopeKey)[0].metadata.context = { used: 80, size: 100 };
  await api('POST', '/api/chat', { prompt: '/compact' });
  assert.deepEqual(
    histories.get(scopeKey)[0].metadata.context,
    { used: 80, size: 100 },
    'only a turn recorded nowhere moves it',
  );
});

test('swarm sessions are excluded from history search and can be cleared by explicit id', async () => {
  const mainKey = scopeKeyFor('claude', WORKDIR, 'default');
  const swarmKey = scopeKeyFor('claude', WORKDIR, 'swarm-1');
  histories.set(mainKey, [{ id: 'm1', role: 'user', content: 'needle in main' }]);
  histories.set(swarmKey, [{ id: 's1', role: 'user', content: 'needle in swarm' }]);

  const searchRes = await api('GET', '/api/history/search?q=needle');
  assert.equal(searchRes.status, 200);
  const { matches } = await searchRes.json();
  assert.deepEqual(matches.map((m) => m.sessionId), ['default']);

  const clearRes = await api('POST', '/api/session/clear', {
    agent: 'claude',
    sessionId: 'swarm-1',
  });
  assert.equal(clearRes.status, 200);
  assert.equal(histories.has(swarmKey), false);
  assert.equal(histories.has(mainKey), true);
});

test('a hidden swarm session turn sends no notification of its own', async () => {
  await api('POST', '/api/chat', { prompt: 'solo' });
  await api('POST', '/api/chat', { prompt: 'member turn', sessionId: 'swarm-1' });
  // The coordinating backend notifies once for the whole round instead.
  assert.deepEqual(notifies, [true, false]);
});

// A turn of `workdir` that waits on `ask`; returns what it was answered.
function waitingTurn(ask, extra) {
  const answers = [];
  activeRequests.set('r1', {
    requestId: 'r1',
    agent: agents.claude,
    scopeKey: 'scope',
    scopeWorkdir: WORKDIR,
    running: true,
    ask: ask && { ...ask, settle: (answer) => answers.push(answer) },
    ...extra,
  });
  return answers;
}

const ask = {
  id: 'ask-1',
  questions: [
    { question: 'Color?', options: [{ label: 'Red' }, { label: 'Blue' }] },
    { question: 'Sizes?', multiSelect: true, options: [{ label: 'S' }, { label: 'L' }] },
  ],
};

test('an answer has to pick what was offered or use its own words', async () => {
  const answers = waitingTurn(ask);
  const answer = async (body, workdir) =>
    (await api('POST', '/api/chat/answer', { requestId: 'r1', askId: 'ask-1', ...body }, workdir)).status;

  assert.equal(await answer({ choices: [['Red'], ['S', 'L']] }), 200);
  assert.equal(await answer({ text: ' Green ' }), 200);
  assert.deepEqual(answers.splice(0), [{ choices: [['Red'], ['S', 'L']] }, { text: 'Green' }]);

  for (const choices of [undefined, [['Red']], [['Green'], ['S']], [['Red', 'Blue'], ['S']], [[], ['S']], ['Red', 'S']]) {
    assert.equal(await answer({ choices }), 400, JSON.stringify(choices));
  }
  assert.equal(await answer({ text: 'x'.repeat(MAX_PROMPT_BYTES + 1) }), 413);
  assert.equal(await answer({ askId: 'old', text: 'late' }), 409);
  assert.equal(await answer({ requestId: 'other', text: 'x' }), 404);
  assert.equal(await answer({ text: 'x' }, '/tmp/elsewhere'), 404, 'another work directory');
  assert.deepEqual(answers, []);
});

test('a message joins only a turn that is running', async () => {
  const steer = async (body) => (await api('POST', '/api/chat/steer', { requestId: 'r1', prompt: 'also this', ...body })).status;
  waitingTurn(null);
  assert.equal(await steer(), 200);
  assert.deepEqual(steered.splice(0), [['claude', 'scope', 'also this']]);
  assert.equal(await steer({ prompt: ' ' }), 400);
  waitingTurn(null, { running: false });
  assert.equal(await steer(), 409, 'still queued');
  waitingTurn(null, { cancelled: true });
  assert.equal(await steer(), 409, 'being stopped');
  waitingTurn(null, { group: true });
  assert.equal(await steer(), 404, 'a Swarm round');
  assert.deepEqual(steered, []);
  activeRequests.clear();
});

test('Codex steer checks workdir and solo turn and waits for the CLI decision', async () => {
  const steer = (prompt, dir) =>
    api('POST', '/api/chat/steer', { requestId: 'r1', prompt }, dir);
  const codex = { agent: agents.codex, session: sessions[0], recordHistory: true };
  waitingTurn(null, { ...codex, recordHistory: false });
  assert.equal((await steer('accepted')).status, 409);
  waitingTurn(null, { ...codex, session: sessions[2] });
  assert.equal((await steer('accepted')).status, 409);
  waitingTurn(null, codex);
  assert.equal((await steer('accepted', '/elsewhere')).status, 404);
  assert.equal((await steer('x'.repeat(MAX_PROMPT_BYTES + 1))).status, 413);
  assert.deepEqual(steered, []);
  assert.equal((await steer('rejected')).status, 409);
  const lost = await steer('lost');
  assert.equal(lost.status, 502);
  assert.equal((await lost.json()).code, 'STEER_UNCONFIRMED');
  assert.equal((await steer('accepted')).status, 200);
  assert.deepEqual(steered.splice(0), ['rejected', 'lost', 'accepted'].map(
    (prompt) => ['codex', 'scope', prompt],
  ));
  activeRequests.clear();
});

test('history lists the background tasks and one can be stopped', async () => {
  const history = await (await api('GET', '/api/history?agent=claude')).json();
  assert.deepEqual(history.tasks, TASKS);
  const stop = async (taskId) => (await api('POST', '/api/chat/tasks/stop', { agent: 'claude', taskId })).status;
  assert.equal(await stop('t1'), 200);
  assert.equal(await stop('gone'), 404);
  assert.equal(await stop('broken'), 404);
});

test('only an app that says so is shown questions', async () => {
  interactive.length = 0;
  await api('POST', '/api/chat', { agent: 'claude', prompt: 'hi' });
  await api('POST', '/api/chat', { agent: 'claude', prompt: 'hi', interactive: true });
  assert.deepEqual(interactive, [false, true]);
});
