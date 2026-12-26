'use strict';

const { randomUUID } = require('crypto');

const {
  AgentAuthError,
  AgentCancelledError,
} = require('./agents');
const { redactSensitiveText } = require('./history');
const { wantsStream, writeStreamEvent, endStream } = require('./sse');

// Tokens arrive faster than a screen repaints. The first of a stretch goes out
// at once, the rest together this often.
const DELTA_MS = 80;
// How long a question waits before the agent is told that nobody is there. It
// then ends its turn, and the question can be answered with a normal message.
const ASK_MS = 30 * 60 * 1000;

function agentPayload(agent) {
  return { key: agent.key, label: agent.label };
}

function sessionPayload(session) {
  return session ? { id: session.id, name: session.name } : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function streamTextFallback(res, requestId, agent, session, deviceId, text) {
  const value = String(text || '');
  if (!value) return;
  const chunks = value.match(/[\s\S]{1,64}/g) || [];
  for (const chunk of chunks) {
    writeStreamEvent(res, 'agent_delta', {
      requestId,
      deviceId,
      agent: agentPayload(agent),
      session: sessionPayload(session),
      text: chunk,
      createdAt: new Date().toISOString(),
    });
    await sleep(18);
  }
}

function createNoopResponder() {
  return {
    streaming: false,
    ready() {},
    event() {
      return false;
    },
    async fallbackText() {},
    final() {},
    cancelled() {},
    authError() {},
    error() {},
  };
}

function createChatResponder({ req, res }) {
  const streaming = wantsStream(req);
  return {
    streaming,
    ready(requestId) {
      if (!streaming) return;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      writeStreamEvent(res, 'ready', { ok: true, requestId });
    },
    event(type, payload) {
      if (!streaming) return false;
      writeStreamEvent(res, type, payload);
      return true;
    },
    async fallbackText({ requestId, agent, session, deviceId, text }) {
      if (!streaming) return;
      await streamTextFallback(res, requestId, agent, session, deviceId, text);
    },
    final(reply) {
      if (streaming) {
        writeStreamEvent(res, 'agent_done', reply);
        endStream(res);
        return undefined;
      }
      return res.json(reply);
    },
    cancelled(payload) {
      if (streaming) {
        writeStreamEvent(res, 'agent_cancelled', payload);
        endStream(res);
        return undefined;
      }
      return res.status(499).json({
        error: 'request cancelled',
        code: 'AGENT_CANCELLED',
      });
    },
    authError(payload, body) {
      if (streaming) {
        writeStreamEvent(res, 'agent_error', payload);
        endStream(res);
        return undefined;
      }
      return res.status(424).json(body);
    },
    error(payload, body) {
      if (streaming) {
        writeStreamEvent(res, 'agent_error', payload);
        endStream(res);
        return undefined;
      }
      return res.status(500).json(body);
    },
  };
}

function directEventPayload({ requestId, agent, session, deviceId, ...payload }) {
  return {
    requestId,
    deviceId,
    agent: agentPayload(agent),
    session: sessionPayload(session),
    ...payload,
    createdAt: new Date().toISOString(),
  };
}

function defaultFinalizeContent({ content }) {
  return content;
}

async function runAgentTurn(options) {
  const {
    agent,
    contextKey,
    dependencies,
    deviceId,
    finalizeBeforeDone = false,
    finalizeContent = defaultFinalizeContent,
    historyMetadata = {},
    initialProgressLines = [],
    // Whether the app that sent this message can show a question card.
    interactive = false,
    notifyTaskCompletion,
    // Where a turn the agent later runs on its own is delivered.
    onBackgroundTurn,
    onAfterDone,
    onAfterError,
    onBeforeDone,
    onBeforeError,
    prompt,
    recordHistory = true,
    // When false, the caller records the user/human message itself (group chat
    // records one human message per round, not one per summoned agent). The
    // streaming assistant bubble is still recorded under recordHistory.
    recordUserMessage = true,
    requestId,
    responder = createNoopResponder(),
    runState = {},
    scopeKey,
    // The key turns are serialized on (enqueueScope + runningScopes). Defaults to
    // scopeKey so single-agent chat is unchanged. Group chat passes each member's
    // own session key instead, so members summoned in one message run in parallel
    // while history still lives under the shared group scopeKey.
    concurrencyKey = scopeKey,
    session,
    signal,
    workdir,
  } = options;
  const {
    broadcastScope,
    enqueueScope,
    getSettings,
    recordContextWindow,
    runAgent,
    runningScopes,
    scopeChains,
    setSettings,
    touchChatSession,
    updateHistoryMessage,
    upsertHistoryMessage,
  } = dependencies;

  const agentKey = options.agentKey || agent.key;
  const createdAt = new Date().toISOString();
  const historyUserId = `${requestId}:user`;
  const historyAssistantId = `${requestId}:assistant`;
  const baseHistoryMetadata = {
    requestId,
    agentKey: agent.key,
    agentLabel: agent.label,
    sessionId: session.id,
    sessionName: session.name,
    ...historyMetadata,
  };

  if (recordHistory) {
    if (recordUserMessage) {
      upsertHistoryMessage(scopeKey, {
        id: historyUserId,
        role: 'user',
        content: prompt,
        agent: agent.key,
        createdAt,
        metadata: baseHistoryMetadata,
      });
    }
    upsertHistoryMessage(scopeKey, {
      id: historyAssistantId,
      role: 'assistant',
      content: '',
      agent: agent.key,
      createdAt,
      metadata: {
        ...baseHistoryMetadata,
        streaming: true,
        awaitingFirstToken: true,
        progressLines: initialProgressLines.filter(
          (line) => typeof line === 'string',
        ),
      },
    });
  }

  // Ordered list of assistant messages within this turn. Each entry is one
  // "segment" ({ ts, text }): the agent's mid-task follow-up notes and its final
  // answer become distinct, individually timestamped messages instead of being
  // collapsed into a single result string. Persisted in metadata.segments.
  const segments = [];
  const serializeSegments = () =>
    segments.map((segment) => ({ ts: segment.ts, text: segment.text }));

  const updateAssistantHistory = (updater) => {
    if (!recordHistory) return;
    updateHistoryMessage(scopeKey, historyAssistantId, (message) => {
      const currentMetadata =
        message &&
        typeof message.metadata === 'object' &&
        !Array.isArray(message.metadata)
          ? message.metadata
          : {};
      return updater({
        ...message,
        content: typeof message.content === 'string' ? message.content : '',
        metadata: currentMetadata,
      });
    });
  };

  // The initial lines say why the turn exists, so they outlast the step lines
  // that scroll past.
  const pinnedLines = Math.min(
    initialProgressLines.filter((line) => typeof line === 'string').length,
    5,
  );
  const persistProgressLine = (line) => {
    updateAssistantHistory((message) => {
      const lines = Array.isArray(message.metadata.progressLines)
        ? message.metadata.progressLines.filter(
            (item) => typeof item === 'string',
          )
        : [];
      if (lines.length === 0 || lines[lines.length - 1] !== line) {
        lines.push(line);
      }
      while (lines.length > 6) lines.splice(pinnedLines, 1);
      return {
        ...message,
        updatedAt: new Date().toISOString(),
        metadata: {
          ...message.metadata,
          ...baseHistoryMetadata,
          streaming: true,
          progressLines: lines,
        },
      };
    });
  };

  const persistDelta = (text) => {
    if (segments.length === 0) {
      segments.push({ ts: new Date().toISOString(), text: '' });
    }
    segments[segments.length - 1].text += text;
    updateAssistantHistory((message) => ({
      ...message,
      content: `${message.content}${text}`,
      updatedAt: new Date().toISOString(),
      metadata: {
        ...message.metadata,
        ...baseHistoryMetadata,
        streaming: true,
        awaitingFirstToken: false,
        segments: serializeSegments(),
      },
    }));
  };

  // A new assistant message started inside the same turn. Open a fresh segment
  // (its own arrival timestamp) and separate it from the previous one in the
  // flat content so search/export still reads naturally.
  const persistSegmentBoundary = () => {
    // A message with no text (only tool calls) leaves its segment empty; the
    // next message reuses it instead of stacking blank segments and separators.
    const last = segments[segments.length - 1];
    if (last && !last.text.trim()) {
      last.ts = new Date().toISOString();
      return;
    }
    segments.push({ ts: new Date().toISOString(), text: '' });
    updateAssistantHistory((message) => {
      const separator = message.content ? '\n\n' : '';
      return {
        ...message,
        content: `${message.content}${separator}`,
        updatedAt: new Date().toISOString(),
        metadata: {
          ...message.metadata,
          ...baseHistoryMetadata,
          streaming: true,
          segments: serializeSegments(),
        },
      };
    });
  };

  const finalizeAssistantHistory = (content, metadata = {}) => {
    updateAssistantHistory((message) => ({
      ...message,
      content,
      updatedAt: new Date().toISOString(),
      metadata: {
        ...message.metadata,
        ...baseHistoryMetadata,
        ...(segments.length ? { segments: serializeSegments() } : {}),
        ...(context ? { context } : {}),
        ...metadata,
        streaming: false,
        awaitingFirstToken: false,
        // Keep the turn's progress/step lines instead of wiping them so the app
        // can fold them into a collapsed "thinking" area on the finished bubble
        // (otherwise codex's execution summary vanishes the moment it ends).
        progressLines: Array.isArray(message.metadata.progressLines)
          ? message.metadata.progressLines
          : [],
      },
    }));
  };

  responder.ready(requestId);

  let streamedText = '';
  // The latest context size the agent reported, kept on the finished reply.
  let context = null;
  let settings;
  const broadcast = (type, payload) =>
    broadcastScope(type, { scopeWorkdir: workdir, agent, session, requestId, deviceId, ...payload });
  // To the client that sent the message, or to every client when it holds no
  // stream open.
  const sendEvent = (type, payload) => {
    const handled = responder.event(type, directEventPayload({
      requestId, deviceId, agent, session, ...payload,
    }));
    if (!handled) broadcast(type, payload);
    return handled;
  };

  let pendingDelta = '';
  let deltaTimer = null;
  const flushDelta = () => {
    if (!pendingDelta) return;
    const text = pendingDelta;
    pendingDelta = '';
    persistDelta(text);
    sendEvent('agent_delta', { text });
  };
  const nextDeltaBatch = () => {
    deltaTimer = pendingDelta ? setTimeout(nextDeltaBatch, DELTA_MS) : null;
    flushDelta();
  };

  const emitRunEvent = (event) => {
    if (event && event.type === 'delta') {
      const text = String(event.text || '');
      if (!text) return;
      streamedText += text;
      pendingDelta += text;
      if (!deltaTimer) nextDeltaBatch();
      return;
    }
    // Everything else keeps its place after the text before it.
    flushDelta();
    if (!event || event.type === 'progress') {
      const line = event && event.line ? String(event.line) : '';
      if (!line) return;
      persistProgressLine(line);
      sendEvent('agent_progress', { line });
      return;
    }
    if (event.type === 'context') {
      // Reported by the CLI process, so only well-formed sizes are kept.
      const used = Number(event.used);
      const size = Number(event.size);
      if (Number.isFinite(used) && used >= 0 && Number.isFinite(size) && size > 0) {
        context = { used: Math.round(used), size: Math.round(size) };
        recordContextWindow(agentKey, settings.model, context.size);
      }
      return;
    }
    if (event.type === 'segment') {
      persistSegmentBoundary();
      sendEvent('agent_segment');
      return;
    }
    if (event.type === 'permission') {
      // The tier an approved plan is carried out on becomes the chat's tier.
      setSettings(agentKey, scopeKey, { permission: event.id }, contextKey);
    }
  };

  // The question on screen goes to every client and into history, so any device
  // can answer it, also after a reload. Null takes it down.
  const showAsk = (ask) => {
    updateAssistantHistory((message) => ({
      ...message,
      updatedAt: new Date().toISOString(),
      metadata: { ...message.metadata, ask },
    }));
    if (sendEvent('agent_ask', { ask })) broadcast('agent_ask', { ask });
  };
  const askOnce = (question, askSignal) => new Promise((resolve) => {
    if (askSignal.aborted) {
      resolve(null);
      return;
    }
    const ask = { id: randomUUID(), ...question };
    const settle = (answer) => {
      if (!runState.ask || runState.ask.id !== ask.id) return;
      runState.ask = null;
      clearTimeout(timer);
      showAsk(null);
      resolve(answer);
    };
    const timer = setTimeout(settle, ASK_MS, null);
    timer.unref?.();
    askSignal.addEventListener('abort', () => settle(null), { once: true });
    runState.ask = { ...ask, settle };
    flushDelta();
    showAsk(ask);
    if (typeof notifyTaskCompletion === 'function') {
      notifyTaskCompletion({
        agent,
        scopeWorkdir: workdir,
        // A plan has no question; its text is the last thing written.
        content: ask.questions[0].question || (segments.length && segments.at(-1).text),
        outcome: 'ask',
      });
    }
  });
  // One question at a time, however many the agent asks at once.
  let lastAsk = Promise.resolve();
  const onAsk = (question, askSignal) => {
    lastAsk = lastAsk.then(() => askOnce(question, askSignal));
    return lastAsk;
  };

  // A failed turn keeps what the agent wrote, with the reason after it.
  const finalizeFailedHistory = (reason, errorCode) => {
    const written = segments.map((segment) => segment.text.trim()).filter(Boolean);
    if (written.length) segments.push({ ts: new Date().toISOString(), text: reason });
    finalizeAssistantHistory([...written, reason].join('\n\n'), { errorCode });
    if (typeof notifyTaskCompletion === 'function') {
      notifyTaskCompletion({ agent, scopeWorkdir: workdir, content: reason, outcome: 'failed' });
    }
  };

  broadcast('agent_start');
  const willQueue =
    runningScopes.has(concurrencyKey) || scopeChains.has(concurrencyKey);
  if (willQueue) {
    broadcast('agent_queued');
    responder.event('agent_queued', directEventPayload({
      requestId,
      deviceId,
      agent,
      session,
    }));
  }

  try {
    const content = await enqueueScope(concurrencyKey, async () => {
      // The turn may have been cancelled while waiting its turn in the queue.
      if (runState.cancelled) throw new AgentCancelledError();
      runningScopes.add(concurrencyKey);
      runState.running = true;
      try {
        settings = getSettings(agentKey, scopeKey, contextKey);
        return await runAgent(agentKey, prompt, emitRunEvent, {
          sessionKey: scopeKey,
          ...(signal ? { signal } : {}),
          workdir,
          settings,
          ...(onBackgroundTurn ? { onBackgroundTurn } : {}),
          ...(interactive ? { onAsk } : {}),
        });
      } finally {
        runState.running = false;
        runningScopes.delete(concurrencyKey);
        clearTimeout(deltaTimer);
        flushDelta();
        if (runState.ask) runState.ask.settle(null);
      }
    });
    if (responder.streaming && !streamedText.trim()) {
      await responder.fallbackText({
        requestId,
        agent,
        session,
        deviceId,
        text: content,
      });
    }
    // A multi-message turn (mid-task follow-ups + a final answer) is fully
    // captured only by the joined segment text, so it supersedes a runner's
    // single result string. For a single-message turn the runner's content is
    // authoritative (it can be fuller than what streamed, e.g. codex's -o file),
    // so we keep it and reconcile the lone segment to match.
    // Only the last segment can be empty: a final message without text.
    if (segments.length && !segments[segments.length - 1].text.trim()) segments.pop();
    const multiSegment = segments.length > 1;
    const baseContent = multiSegment
      ? segments
          .map((segment) => segment.text)
          .join('\n\n')
          .trim()
      : content;
    const finalContent = finalizeContent({
      content: baseContent,
      rawContent: content,
      streamedText,
      segments,
    });
    if (!multiSegment) {
      // Collapse to a single segment whose text is exactly the final content, so
      // the app renders one timestamped message that matches finalContent.
      const ts = segments.length ? segments[0].ts : new Date().toISOString();
      segments.length = 0;
      if (finalContent) segments.push({ ts, text: finalContent });
    }
    touchChatSession(contextKey, session.id);
    if (finalizeBeforeDone) {
      finalizeAssistantHistory(finalContent);
    }
    if (typeof onBeforeDone === 'function') {
      onBeforeDone({ content: finalContent, rawContent: content, streamedText });
    }
    broadcast('agent_done');
    if (typeof notifyTaskCompletion === 'function') {
      notifyTaskCompletion({
        agent,
        scopeWorkdir: workdir,
        content: content || streamedText,
      });
    }
    if (!finalizeBeforeDone) {
      finalizeAssistantHistory(finalContent);
    }
    const completedAt = new Date().toISOString();
    const reply = {
      requestId,
      agent: agentPayload(agent),
      session: sessionPayload(session),
      message: {
        role: 'assistant',
        content: finalContent,
        segments: serializeSegments(),
        ...(context ? { context } : {}),
        createdAt: completedAt,
      },
    };
    responder.final(reply);
    if (typeof onAfterDone === 'function') {
      onAfterDone({ content: finalContent, rawContent: content, streamedText, reply });
    }
    return { status: 'done', content: finalContent, rawContent: content, streamedText, reply };
  } catch (err) {
    if (err instanceof AgentCancelledError || err.code === 'AGENT_CANCELLED') {
      finalizeAssistantHistory(streamedText, { cancelled: true });
      if (!runState.cancelEventSent) {
        runState.cancelEventSent = true;
        broadcast('agent_cancelled');
      }
      responder.cancelled(directEventPayload({
        requestId,
        deviceId,
        agent,
        session,
      }));
      return { status: 'cancelled', streamedText };
    }

    if (err instanceof AgentAuthError || err.code === 'NOT_LOGGED_IN') {
      const message =
        `${agentPayload(agent).label} is not logged in on the backend host. ` +
        'Log in there, then try again.';
      finalizeFailedHistory(message, 'NOT_LOGGED_IN');
      if (typeof onBeforeError === 'function') {
        onBeforeError({ err, errorMessage: message, code: 'NOT_LOGGED_IN' });
      }
      broadcast('agent_error', { error: message, code: 'NOT_LOGGED_IN' });
      responder.authError(directEventPayload({
        requestId,
        deviceId,
        agent,
        session,
        error: message,
        code: 'NOT_LOGGED_IN',
      }), {
        error: message,
        code: 'NOT_LOGGED_IN',
        agent: agent.key,
      });
      if (typeof onAfterError === 'function') {
        onAfterError({ err, errorMessage: message, code: 'NOT_LOGGED_IN' });
      }
      return { status: 'error', err, errorMessage: message, code: 'NOT_LOGGED_IN' };
    }

    const errorMessage = err.message || 'agent request failed';
    const errorCode = err.code || options.defaultErrorCode || 'AGENT_ERROR';
    finalizeFailedHistory(errorMessage, errorCode);
    if (typeof onBeforeError === 'function') {
      onBeforeError({ err, errorMessage, code: err.code });
    }
    broadcast('agent_error', { error: errorMessage, code: err.code });
    responder.error(directEventPayload({
      requestId,
      deviceId,
      agent,
      session,
      error: errorMessage,
      code: err.code,
    }), { error: errorMessage });
    if (typeof onAfterError === 'function') {
      onAfterError({ err, errorMessage, code: err.code });
    }
    return { status: 'error', err, errorMessage, code: err.code };
  }
}

function taskCompletionSnippet(value) {
  const redacted = redactSensitiveText(value);
  const firstLine =
    redacted
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .find((line) => line.length > 0) || '';
  if (!firstLine) return 'Task completed.';
  if (firstLine.length <= 140) return firstLine;
  return `${firstLine.slice(0, 137)}...`;
}

const NOTICE_TITLES = {
  done: ['finished', '已完成'],
  failed: ['stopped with an error', '出错停止'],
  ask: ['needs your answer', '需要你回答'],
};

// A turn that ends or asks something notifies devices only when none has its
// workdir open, since those already see it.
function createTaskCompletionNotifier({ hasPresence, notifyAll }) {
  return function notifyTaskCompletion({ agent, scopeWorkdir, content, outcome = 'done' }) {
    if (hasPresence(scopeWorkdir)) return;
    const body = taskCompletionSnippet(content);
    const [title, titleZh] = NOTICE_TITLES[outcome];
    notifyAll({
      title: `${agent.label} ${title}`,
      titleZh: `${agent.label} ${titleZh}`,
      message: body,
      messageZh: body,
      scopeWorkdir,
      category: 'task',
    });
  };
}

// Where a turn an agent runs on its own lands: a reply of its own in the
// conversation, with no user message before it, queued on the scope like any
// other turn so a message sent meanwhile waits for it, as it does in the CLI.
// Stop cancels it like any turn, and a session deleted meanwhile drops it.
function createBackgroundTurnHandler({
  activeRequests,
  agentTurnDependencies,
  notifyTaskCompletion,
  resolveChatSession,
  scopeKeyFor,
}) {
  return function backgroundTurnHandler({ agent, contextKey, sessionId, workdir }) {
    return ({ progressLines, run, cancel }) => {
      const session = resolveChatSession(contextKey, sessionId);
      if (!session) return;
      const requestId = `${agent.key}.background.${randomUUID()}`;
      const scopeKey = scopeKeyFor(agent.key, workdir, session.id);
      const abortController = new AbortController();
      abortController.signal.addEventListener('abort', cancel, { once: true });
      const runState = {
        requestId,
        agent,
        session,
        deviceId: 'agent-background',
        scopeKey,
        scopeWorkdir: workdir,
        cancelled: false,
        cancelEventSent: false,
        abortController,
      };
      activeRequests.set(requestId, runState);
      runAgentTurn({
        agent,
        contextKey,
        dependencies: {
          ...agentTurnDependencies(),
          runAgent: (_agentKey, _prompt, onEvent) => run(onEvent),
        },
        deviceId: 'agent-background',
        finalizeContent({ content, streamedText }) {
          return String(content || streamedText || '').trim();
        },
        initialProgressLines: progressLines,
        notifyTaskCompletion,
        prompt: '',
        recordUserMessage: false,
        requestId,
        runState,
        scopeKey,
        session,
        workdir,
      }).catch((err) => {
        console.error(`[${agent.key}] background turn failed: ${err.message}`);
      }).finally(() => activeRequests.delete(requestId));
    };
  };
}

module.exports = {
  agentPayload,
  createBackgroundTurnHandler,
  createChatResponder,
  createNoopResponder,
  createTaskCompletionNotifier,
  runAgentTurn,
  sessionPayload,
};
