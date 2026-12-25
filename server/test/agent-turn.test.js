'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  createBackgroundTurnHandler,
  createChatResponder,
  createNoopResponder,
  createTaskCompletionNotifier,
  runAgentTurn,
} = require('../lib/agent-turn');
const { claudeBackgroundTurn } = require('../lib/agents');

const agent = { key: 'claude', label: 'Claude' };
const session = { id: 'default', name: 'Main' };

function reqWithAccept(accept) {
  return {
    get(name) {
      return String(name || '').toLowerCase() === 'accept' ? accept : '';
    },
  };
}

function fakeResponse() {
  return {
    destroyed: false,
    writableEnded: false,
    statusCode: 200,
    headers: null,
    writes: [],
    jsonBody: null,
    writeHead(statusCode, headers) {
      this.statusCode = statusCode;
      this.headers = headers;
    },
    write(chunk) {
      this.writes.push(String(chunk));
    },
    end() {
      this.writableEnded = true;
    },
    status(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    json(body) {
      this.jsonBody = body;
      this.writableEnded = true;
      return this;
    },
  };
}

function parseSse(writes) {
  return writes
    .join('')
    .trim()
    .split(/\n\n+/)
    .filter(Boolean)
    .map((packet) => {
      const lines = packet.split('\n');
      const event = lines
        .find((line) => line.startsWith('event: '))
        .slice('event: '.length);
      const data = JSON.parse(
        lines.find((line) => line.startsWith('data: ')).slice('data: '.length),
      );
      return { event, data };
    });
}

function makeHarness(runAgentImpl, options = {}) {
  const broadcasts = [];
  const calls = [];
  const histories = new Map();
  const touched = [];
  const runningScopes = options.runningScopes || new Set();
  const scopeChains = options.scopeChains || new Map();
  const settings = options.settings || { permission: 'bypass' };

  const listFor = (scopeKey) => {
    if (!histories.has(scopeKey)) histories.set(scopeKey, []);
    return histories.get(scopeKey);
  };

  return {
    broadcasts,
    calls,
    histories,
    touched,
    runningScopes,
    scopeChains,
    dependencies: {
      broadcastScope(type, payload) {
        broadcasts.push({ type, payload: { ...payload } });
      },
      enqueueScope(scopeKey, taskFn) {
        calls.push({ type: 'enqueue', scopeKey });
        return taskFn();
      },
      getSettings(agentKey, scopeKey, fallbackKey) {
        calls.push({ type: 'settings', agentKey, scopeKey, fallbackKey });
        return settings;
      },
      recordContextWindow(agentKey, model, size) {
        calls.push({ type: 'contextWindow', agentKey, model, size });
      },
      runningScopes,
      runAgent(agentKey, prompt, onEvent, runOptions) {
        calls.push({ type: 'runAgent', agentKey, prompt, runOptions });
        return runAgentImpl(onEvent, runOptions);
      },
      scopeChains,
      touchChatSession(contextKey, sessionId) {
        touched.push({ contextKey, sessionId });
      },
      updateHistoryMessage(scopeKey, messageId, updater) {
        const list = listFor(scopeKey);
        const index = list.findIndex((message) => message.id === messageId);
        if (index === -1) return false;
        list[index] = updater(list[index]);
        return true;
      },
      upsertHistoryMessage(scopeKey, message) {
        const list = listFor(scopeKey);
        const index = list.findIndex((item) => item.id === message.id);
        if (index === -1) list.push(message);
        else list[index] = { ...list[index], ...message };
      },
    },
  };
}

function turnOptions(overrides = {}) {
  const abortController = new AbortController();
  return {
    agent,
    contextKey: 'context',
    deviceId: 'device-1234',
    prompt: 'hello',
    requestId: 'req-1',
    runState: {
      cancelled: false,
      cancelEventSent: false,
    },
    scopeKey: 'scope',
    session,
    signal: abortController.signal,
    workdir: '/repo',
    ...overrides,
  };
}

test('SSE responder preserves direct event order while scope events keep start/queued/done', async () => {
  const response = fakeResponse();
  const scopeChains = new Map([['scope', Promise.resolve()]]);
  const harness = makeHarness(
    async (onEvent) => {
      onEvent({ type: 'progress', line: 'thinking' });
      onEvent({ type: 'delta', text: 'hi' });
      return 'hi';
    },
    { scopeChains },
  );
  const responder = createChatResponder({
    req: reqWithAccept('text/event-stream'),
    res: response,
  });

  await runAgentTurn(turnOptions({ responder, dependencies: harness.dependencies }));

  assert.deepEqual(
    parseSse(response.writes).map((event) => event.event),
    ['ready', 'agent_queued', 'agent_progress', 'agent_delta', 'agent_done'],
  );
  assert.deepEqual(
    harness.broadcasts.map((event) => event.type),
    ['agent_start', 'agent_queued', 'agent_done'],
  );
  assert.equal(harness.runningScopes.size, 0);
  // Settings are the session's own, falling back to Main's (the context key).
  assert.deepEqual(
    harness.calls
      .filter((call) => call.type === 'settings')
      .map(({ scopeKey, fallbackKey }) => ({ scopeKey, fallbackKey })),
    [{ scopeKey: 'scope', fallbackKey: 'context' }],
  );
});

test('JSON responder returns the final reply and broadcasts progress and delta', async () => {
  const response = fakeResponse();
  let notified = null;
  const harness = makeHarness(async (onEvent) => {
    onEvent({ type: 'progress', line: 'working' });
    onEvent({ type: 'delta', text: 'done' });
    return 'done';
  });
  const responder = createChatResponder({
    req: reqWithAccept('application/json'),
    res: response,
  });

  await runAgentTurn(turnOptions({
    responder,
    dependencies: harness.dependencies,
    notifyTaskCompletion(payload) {
      notified = payload;
    },
  }));

  assert.equal(response.statusCode, 200);
  assert.equal(response.jsonBody.message.content, 'done');
  assert.equal(notified.content, 'done');
  assert.deepEqual(
    harness.broadcasts.map((event) => event.type),
    ['agent_start', 'agent_progress', 'agent_delta', 'agent_done'],
  );
  assert.equal(response.writes.length, 0);
});

test('cancelled queued turns do not run the agent and return the preserved cancel response', async () => {
  const response = fakeResponse();
  const harness = makeHarness(async () => {
    throw new Error('agent should not run');
  });
  const responder = createChatResponder({
    req: reqWithAccept('application/json'),
    res: response,
  });

  await runAgentTurn(turnOptions({
    dependencies: harness.dependencies,
    responder,
    runState: {
      cancelled: true,
      cancelEventSent: false,
    },
  }));

  assert.equal(
    harness.calls.some((call) => call.type === 'runAgent'),
    false,
  );
  assert.equal(response.statusCode, 499);
  assert.deepEqual(response.jsonBody, {
    error: 'request cancelled',
    code: 'AGENT_CANCELLED',
  });
  assert.deepEqual(
    harness.broadcasts.map((event) => event.type),
    ['agent_start', 'agent_cancelled'],
  );
  assert.equal(harness.runningScopes.size, 0);
});

test('generic agent errors finalize history, broadcast agent_error, and return JSON 500', async () => {
  const response = fakeResponse();
  const error = new Error('boom');
  error.code = 'BOOM';
  const harness = makeHarness(async () => {
    throw error;
  });
  const responder = createChatResponder({
    req: reqWithAccept('application/json'),
    res: response,
  });

  await runAgentTurn(turnOptions({ responder, dependencies: harness.dependencies }));

  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.jsonBody, { error: 'boom' });
  assert.deepEqual(
    harness.broadcasts.map((event) => event.type),
    ['agent_start', 'agent_error'],
  );
  const messages = harness.histories.get('scope');
  assert.equal(messages[1].content, 'boom');
  assert.equal(messages[1].metadata.streaming, false);
  assert.equal(messages[1].metadata.errorCode, 'BOOM');
});

test('multi-message turn keeps each segment with its own timestamp', async () => {
  const response = fakeResponse();
  const scopeChains = new Map([['scope', Promise.resolve()]]);
  const harness = makeHarness(
    async (onEvent) => {
      onEvent({ type: 'delta', text: 'Looking into it' });
      onEvent({ type: 'segment' });
      onEvent({ type: 'delta', text: 'All done' });
      // Claude's result event only carries the final message.
      return 'All done';
    },
    { scopeChains },
  );
  const responder = createChatResponder({
    req: reqWithAccept('text/event-stream'),
    res: response,
  });

  await runAgentTurn(turnOptions({ responder, dependencies: harness.dependencies }));

  const events = parseSse(response.writes).map((event) => event.event);
  assert.deepEqual(events, [
    'ready',
    'agent_queued',
    'agent_delta',
    'agent_segment',
    'agent_delta',
    'agent_done',
  ]);

  const messages = harness.histories.get('scope');
  const assistant = messages[1];
  // The flat content keeps both messages (not just the runner's final result).
  assert.equal(assistant.content, 'Looking into it\n\nAll done');
  const segments = assistant.metadata.segments;
  assert.equal(segments.length, 2);
  assert.equal(segments[0].text, 'Looking into it');
  assert.equal(segments[1].text, 'All done');
  assert.ok(segments[0].ts && segments[1].ts, 'each segment carries a timestamp');

  const done = parseSse(response.writes).find((event) => event.event === 'agent_done');
  assert.equal(done.data.message.content, 'Looking into it\n\nAll done');
  assert.equal(done.data.message.segments.length, 2);
});

test('messages without text leave no empty segments or blank lines', async () => {
  const harness = makeHarness(async (onEvent) => {
    // Claude opens a message per tool call; most carry no text.
    onEvent({ type: 'segment' });
    onEvent({ type: 'segment' });
    onEvent({ type: 'delta', text: 'Looking into it' });
    onEvent({ type: 'segment' });
    onEvent({ type: 'segment' });
    onEvent({ type: 'delta', text: 'All done' });
    onEvent({ type: 'segment' });
    return 'All done';
  });

  await runAgentTurn(turnOptions({ dependencies: harness.dependencies }));

  const assistant = harness.histories.get('scope')[1];
  assert.equal(assistant.content, 'Looking into it\n\nAll done');
  assert.deepEqual(
    assistant.metadata.segments.map((segment) => segment.text),
    ['Looking into it', 'All done'],
  );
});

test('single-message turn keeps the runner result and one timestamped segment', async () => {
  const harness = makeHarness(async (onEvent) => {
    onEvent({ type: 'delta', text: 'partial' });
    // Runner's authoritative content is fuller than what streamed.
    return 'partial answer';
  });

  await runAgentTurn(turnOptions({ dependencies: harness.dependencies }));

  const assistant = harness.histories.get('scope')[1];
  assert.equal(assistant.content, 'partial answer');
  assert.equal(assistant.metadata.segments.length, 1);
  assert.equal(assistant.metadata.segments[0].text, 'partial answer');
  assert.ok(assistant.metadata.segments[0].ts);
});

test('the last context size the agent reports is kept on the reply and in history', async () => {
  const harness = makeHarness(async (onEvent) => {
    onEvent({ type: 'context', used: 1000, size: 200000 });
    onEvent({ type: 'delta', text: 'done' });
    onEvent({ type: 'context', used: 1800.4, size: 200000 });
    // A malformed report never replaces a good one.
    onEvent({ type: 'context', used: 5, size: 0 });
    return 'done';
  }, { settings: { model: 'test-model' } });

  const result = await runAgentTurn(turnOptions({ dependencies: harness.dependencies }));

  assert.deepEqual(result.reply.message.context, { used: 1800, size: 200000 });
  const assistant = harness.histories.get('scope')[1];
  assert.deepEqual(assistant.metadata.context, { used: 1800, size: 200000 });
  assert.deepEqual(harness.calls.filter((call) => call.type === 'contextWindow'), [
    { type: 'contextWindow', agentKey: agent.key, model: 'test-model', size: 200000 },
    { type: 'contextWindow', agentKey: agent.key, model: 'test-model', size: 200000 },
  ]);
});

test('tokens go out in batches, in place among the other events', async () => {
  const response = fakeResponse();
  const harness = makeHarness(async (onEvent) => {
    for (const text of ['a', 'b', 'c']) onEvent({ type: 'delta', text });
    onEvent({ type: 'progress', line: 'Tool: ls' });
    onEvent({ type: 'delta', text: 'd' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    for (const text of ['e', 'f']) onEvent({ type: 'delta', text });
    return 'abcdef';
  });
  const responder = createChatResponder({ req: reqWithAccept('text/event-stream'), res: response });
  await runAgentTurn(turnOptions({ responder, dependencies: harness.dependencies }));
  assert.deepEqual(
    parseSse(response.writes).slice(1, -1).map(({ data }) => data.text || data.line),
    ['a', 'bc', 'Tool: ls', 'd', 'e', 'f'],
  );
  assert.equal(harness.histories.get('scope')[1].content, 'abcdef');
});

test('a failed turn keeps what was written, says why and notifies', async () => {
  const harness = makeHarness(async (onEvent) => {
    onEvent({ type: 'delta', text: 'Half the work' });
    throw new Error('API Error: Overloaded');
  });
  const sent = [];
  await runAgentTurn(turnOptions({
    dependencies: harness.dependencies,
    notifyTaskCompletion: ({ content, outcome }) => sent.push([content, outcome]),
  }));
  const { content, metadata } = harness.histories.get('scope')[1];
  assert.equal(content, 'Half the work\n\nAPI Error: Overloaded');
  assert.deepEqual(metadata.segments.map((segment) => segment.text), ['Half the work', 'API Error: Overloaded']);
  assert.equal(metadata.errorCode, 'AGENT_ERROR');
  assert.deepEqual(sent, [['API Error: Overloaded', 'failed']]);
});

test('a question waits on every device, survives a reload and takes one answer', async () => {
  const response = fakeResponse();
  const runState = { cancelled: false };
  const sent = [];
  const signal = new AbortController().signal;
  const pick = (label) => ({ kind: 'question', questions: [{ question: `${label}?`, options: [{ label }] }] });
  const harness = makeHarness(async (onEvent, { onAsk }) => {
    onEvent({ type: 'delta', text: 'Let me ask.' });
    // Asked at once, shown one after the other.
    const answers = await Promise.all([onAsk(pick('A'), signal), onAsk(pick('B'), signal)]);
    onEvent({ type: 'permission', id: 'auto' });
    return JSON.stringify(answers);
  });
  const saved = [];
  harness.dependencies.setSettings = (...args) => saved.push(args);
  const responder = createChatResponder({ req: reqWithAccept('text/event-stream'), res: response });
  const turn = runAgentTurn(turnOptions({
    responder, runState, interactive: true, dependencies: harness.dependencies,
    notifyTaskCompletion: ({ content, outcome }) => sent.push([content, outcome]),
  }));
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const stored = () => harness.histories.get('scope')[1].metadata.ask;

  await tick();
  assert.equal(stored().questions[0].question, 'A?');
  assert.equal(stored().id, runState.ask.id);
  assert.equal('settle' in stored(), false);
  runState.ask.settle({ choices: [['A']] });
  await tick();
  assert.equal(stored().questions[0].question, 'B?');
  runState.ask.settle({ text: 'neither' });
  await turn;

  assert.equal(stored(), null);
  assert.equal(runState.ask, null);
  const asks = (list) => list.map((ask) => ask && ask.questions[0].question);
  const direct = parseSse(response.writes).filter((event) => event.event === 'agent_ask');
  const shared = harness.broadcasts.filter((event) => event.type === 'agent_ask');
  assert.deepEqual(asks(direct.map((event) => event.data.ask)), ['A?', null, 'B?', null]);
  assert.deepEqual(asks(shared.map((event) => event.payload.ask)), ['A?', null, 'B?', null]);
  assert.deepEqual(sent.slice(0, 2), [['A?', 'ask'], ['B?', 'ask']]);
  assert.deepEqual(saved, [['claude', 'scope', { permission: 'auto' }, 'context']]);
});

test('a question goes away with its turn, and nobody is asked who cannot answer', async () => {
  const controller = new AbortController();
  const runState = {};
  let answer = 'pending';
  const harness = makeHarness(async (_onEvent, { onAsk }) => {
    const asked = onAsk({ kind: 'question', questions: [{ question: 'Sure?', options: [] }] }, controller.signal);
    setImmediate(() => controller.abort());
    answer = await asked;
    return 'done';
  });
  await runAgentTurn(turnOptions({ runState, interactive: true, dependencies: harness.dependencies }));
  assert.equal(answer, null);
  assert.equal(runState.ask, null);

  const silent = makeHarness(async (_onEvent, options) => {
    assert.equal('onAsk' in options, false);
    return 'done';
  });
  await runAgentTurn(turnOptions({ dependencies: silent.dependencies }));
});

test('no-op responder broadcasts scheduled progress and does not require task notification', async () => {
  const harness = makeHarness(async (onEvent) => {
    onEvent({ type: 'progress', line: 'quota resumed' });
    onEvent({ type: 'delta', text: ' scheduled ' });
    return ' scheduled done ';
  });

  await runAgentTurn(turnOptions({
    dependencies: harness.dependencies,
    finalizeContent({ content, streamedText }) {
      return String(content || streamedText || '').trim();
    },
    historyMetadata: {
      scheduledQuotaMessageId: 'schedule-1',
      quotaSourceKey: 'claude',
    },
    initialProgressLines: ['Scheduled after quota reset.'],
    responder: createNoopResponder(),
  }));

  assert.deepEqual(
    harness.broadcasts.map((event) => event.type),
    ['agent_start', 'agent_progress', 'agent_delta', 'agent_done'],
  );
  const messages = harness.histories.get('scope');
  // Progress/step lines are kept after the turn finishes so the app can fold
  // them into a collapsed "thinking" area instead of dropping them on done.
  assert.deepEqual(messages[1].metadata.progressLines, [
    'Scheduled after quota reset.',
    'quota resumed',
  ]);
  assert.equal(messages[1].content, 'scheduled done');
});

test('the lines that say why a turn exists outlast the step lines', async () => {
  const harness = makeHarness(async (onEvent) => {
    for (let i = 1; i <= 8; i += 1) {
      onEvent({ type: 'progress', line: `step ${i}` });
    }
    onEvent({ type: 'delta', text: 'done' });
    return 'done';
  });

  await runAgentTurn(turnOptions({
    dependencies: harness.dependencies,
    initialProgressLines: ['Background task: sleep finished'],
    recordUserMessage: false,
  }));

  const messages = harness.histories.get('scope');
  assert.equal(messages.length, 1, 'no user message before it');
  assert.deepEqual(messages[0].metadata.progressLines, [
    'Background task: sleep finished',
    'step 4',
    'step 5',
    'step 6',
    'step 7',
    'step 8',
  ]);
});

function claudeText(id, text) {
  return { type: 'assistant', message: { id, content: [{ type: 'text', text }] } };
}

function claudeTool(id) {
  return {
    type: 'assistant',
    message: { id, content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] },
  };
}

test('a background turn that only runs tools never reaches the conversation', () => {
  const started = [];
  const turn = claudeBackgroundTurn((start) => started.push(start), []);
  turn.onMessage(claudeTool('m1'));
  turn.finish({ type: 'result', subtype: 'success', result: '' });
  assert.equal(started.length, 0);
});

test('a background turn opens on its first text and replays what came before', async () => {
  const started = [];
  const turn = claudeBackgroundTurn((start) => started.push(start), [
    { type: 'system', subtype: 'task_notification', summary: 'sleep  finished' },
  ]);
  turn.onMessage(claudeTool('m1'));
  turn.onMessage(claudeText('m2', 'All done.'));
  assert.equal(started.length, 1);
  assert.deepEqual(started[0].progressLines, ['Background task: sleep finished']);

  const events = [];
  const done = started[0].run((event) => events.push(event));
  turn.onMessage(claudeText('m3', 'One more thing.'));
  turn.finish({ type: 'result', subtype: 'success', result: 'One more thing.' });
  assert.equal(await done, 'One more thing.');
  assert.deepEqual(
    events.map((event) => event.type),
    ['progress', 'segment', 'delta', 'progress', 'segment', 'delta', 'progress'],
  );
});

test('a background turn without a known trigger still says it started on its own', () => {
  const started = [];
  const turn = claudeBackgroundTurn((start) => started.push(start), []);
  turn.onMessage(claudeText('m1', 'Hi again.'));
  assert.deepEqual(started[0].progressLines, ['Claude continued on its own.']);
  turn.fail(new Error('gone'));

  const late = claudeBackgroundTurn((start) => started.push(start), [], null, true);
  late.onMessage(claudeText('m2', 'Your late message.'));
  assert.deepEqual(started[1].progressLines, [], 'a message of the user started this one');
  late.fail(new Error('gone'));
});

test('a cancelled background turn interrupts Claude and rejects as cancelled', async () => {
  const started = [];
  let interrupted = 0;
  const turn = claudeBackgroundTurn((start) => started.push(start), [], () => {
    interrupted += 1;
  });
  turn.onMessage(claudeText('m1', 'Working.'));
  const done = started[0].run(() => {});
  started[0].cancel();
  assert.equal(interrupted, 1);
  turn.finish({ type: 'result', subtype: 'error_during_execution', is_error: true });
  await assert.rejects(done, { name: 'AgentCancelledError' });
});

test('a background turn that fails shows, even before it wrote anything', async () => {
  const started = [];
  const turn = claudeBackgroundTurn((start) => started.push(start), []);
  turn.finish({ type: 'result', subtype: 'success', is_error: true, result: 'Usage limit reached' });
  await assert.rejects(started[0].run(() => {}), { message: 'Usage limit reached' });
});

test('a finished turn notifies only when no device has its workdir open', () => {
  const sent = [];
  const notify = createTaskCompletionNotifier({
    hasPresence: (workdir) => workdir === '/open',
    notifyAll: (payload) => sent.push(payload),
  });

  notify({ agent, scopeWorkdir: '/open', content: 'done' });
  notify({ agent, scopeWorkdir: '/away', content: '\n  first   line \nsecond' });
  notify({ agent, scopeWorkdir: '/away', content: 'x'.repeat(200) });
  notify({ agent, scopeWorkdir: '/away', content: '' });

  assert.deepEqual(sent.map((payload) => payload.message), [
    'first line',
    `${'x'.repeat(137)}...`,
    'Task completed.',
  ]);
  notify({ agent, scopeWorkdir: '/away', content: 'Overloaded', outcome: 'failed' });
  assert.equal(sent.pop().title, 'Claude stopped with an error');
  assert.equal(sent[0].title, 'Claude finished');
  assert.equal(sent[0].category, 'task');
  assert.equal(sent[0].scopeWorkdir, '/away');
});

test('a background turn lands as a reply of its own unless its session is gone', async () => {
  const harness = makeHarness(async () => 'unused');
  const activeRequests = new Map();
  let notified = null;
  const handler = createBackgroundTurnHandler({
    activeRequests,
    agentTurnDependencies: () => harness.dependencies,
    notifyTaskCompletion: (payload) => {
      notified = payload;
    },
    resolveChatSession: (_contextKey, sessionId) => (sessionId === 'gone' ? null : session),
    scopeKeyFor: (agentKey, workdir, sessionId) => `${workdir}|${agentKey}|${sessionId}`,
  });
  const failRun = async () => {
    throw new Error('a dropped turn must not run');
  };

  handler({ agent, contextKey: 'context', sessionId: 'gone', workdir: '/w' })({
    progressLines: [],
    run: failRun,
    cancel() {},
  });
  assert.equal(activeRequests.size, 0);

  handler({ agent, contextKey: 'context', sessionId: session.id, workdir: '/w' })({
    progressLines: ['task finished'],
    run: async (onEvent) => {
      onEvent({ type: 'delta', text: 'background reply' });
      return 'background reply';
    },
    cancel() {},
  });
  assert.equal(activeRequests.size, 1);
  while (activeRequests.size > 0) await new Promise((resolve) => setImmediate(resolve));

  const history = harness.histories.get('/w|claude|default');
  assert.deepEqual(history.map((message) => message.role), ['assistant']);
  assert.equal(history[0].content, 'background reply');
  assert.equal(notified.content, 'background reply');
});
