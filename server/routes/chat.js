'use strict';

const { randomUUID } = require('crypto');
const express = require('express');
const { boundedInteger } = require('../lib/bounded-integer');

// Whether `choices` picks from what was offered: one label per question, or more
// where the question allows it.
function areChoices(questions, choices) {
  return (
    Array.isArray(choices) &&
    choices.length === questions.length &&
    questions.every(({ options, multiSelect }, index) => {
      const picked = choices[index];
      return (
        Array.isArray(picked) &&
        picked.length > 0 &&
        (multiSelect || picked.length === 1) &&
        picked.every((label) => options.some((option) => option.label === label))
      );
    })
  );
}

module.exports = function createChatRouter(ctx) {
  const {
    DEFAULT_AGENT,
    MAX_PROMPT_BYTES,
    activeRequests,
    agentRequiredOrUnknownError,
    agentTasks,
    agentTurnDependencies,
    backgroundTurnHandler,
    broadcastScope,
    clearHistory,
    contextWindowFor,
    purgeSession,
    createChatResponder,
    finalizeStaleStreamingHistory,
    getAgent,
    getSettings,
    listAgents,
    listChatSessions,
    markdownForConversation,
    normalizeDeviceId,
    notifyTaskCompletion,
    readHistory,
    requestWorkdir,
    resolveAgentScope,
    resolveChatSession,
    runAgentTurn,
    runningScopes,
    safeDownloadName,
    scopeChains,
    scopeKeyFor,
    searchHistory,
    sendWorkdirError,
    sessionContextKeyFor,
    sessionPayload,
    steerAgent,
    stopAgentTask,
    touchChatSession,
    updateHistoryMessage,
  } = ctx;
  const router = express.Router();

  // False after answering a prompt the backend does not take.
  function acceptsPrompt(prompt, res) {
    if (!prompt) {
      res.status(400).json({ error: 'prompt is required' });
      return false;
    }
    if (Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES) {
      res.status(413).json({ error: 'prompt exceeds the size limit', code: 'PROMPT_TOO_LARGE' });
      return false;
    }
    return true;
  }

  // The unfinished turn a request names, or null after answering why not.
  // Shared sessions: any device currently in the same work directory may act on
  // the turn, not just the device that started it.
  function activeTurn(req, res) {
    const requestId = String(req.body.requestId || '').trim();
    if (!requestId) {
      res.status(400).json({ error: 'requestId is required' });
      return null;
    }
    const runState = activeRequests.get(requestId);
    // A group round shares activeRequests but has no single agent; it is cancelled
    // through /api/group/chat/cancel, so ignore it here.
    let found = !!runState && !runState.group;
    if (found && runState.scopeWorkdir) {
      try {
        found = runState.scopeWorkdir === requestWorkdir(req);
      } catch (err) {
        sendWorkdirError(res, err);
        return null;
      }
    }
    if (found) return runState;
    res.status(404).json({ error: 'request not found', code: 'REQUEST_NOT_FOUND' });
    return null;
  }

  router.post('/api/chat', async (req, res) => {
    const agentKey = String(req.body.agent || DEFAULT_AGENT).trim();
    const requestId = String(req.body.requestId || randomUUID()).trim();
    const prompt = String(req.body.prompt || '').trim();
    const requestedSessionId = String(req.body.sessionId || '').trim();
    const recordHistory = req.body.recordHistory !== false;
    const deviceId = normalizeDeviceId(req.get('x-device-id'));
    if (!acceptsPrompt(prompt, res)) return;
    const scope = resolveAgentScope(req, res, {
      agentKey,
      sessionId: requestedSessionId,
      agentError: (key) => ({ status: 400, body: { error: `unknown agent: ${key}` } }),
      beforeWorkdir: () => {
        if (!activeRequests.has(requestId)) return true;
        res.status(409).json({
          error: 'request already running',
          code: 'REQUEST_BUSY',
        });
        return false;
      },
    });
    if (!scope) return;
    const { agent, workdir, contextKey, session: chatSession, scopeKey } = scope;
    touchChatSession(contextKey, chatSession.id);

    const abortController = new AbortController();
    const historyAssistantId = `${requestId}:assistant`;
    const runState = {
      requestId,
      agent,
      session: chatSession,
      deviceId,
      scopeKey,
      scopeWorkdir: workdir,
      recordHistory,
      historyAssistantId,
      cancelled: false,
      cancelEventSent: false,
      abortController,
    };
    activeRequests.set(requestId, runState);
    const responder = createChatResponder({ req, res });

    try {
      const outcome = await runAgentTurn({
        agent,
        agentKey,
        contextKey,
        dependencies: agentTurnDependencies(),
        deviceId,
        interactive: req.body.interactive === true,
        // A hidden swarm session's turn belongs to a round on another
        // backend, which sends that round's one notification.
        notifyTaskCompletion: chatSession.kind === 'swarm' ? undefined : notifyTaskCompletion,
        onBackgroundTurn: backgroundTurnHandler({
          agent,
          contextKey,
          sessionId: chatSession.id,
          workdir,
        }),
        prompt,
        recordHistory,
        requestId,
        responder,
        runState,
        scopeKey,
        session: chatSession,
        signal: abortController.signal,
        workdir,
      });
      // A turn recorded nowhere (a compaction) still changes what the
      // conversation occupies; the meter reads the latest reply, so it moves
      // there and survives a reload.
      const context = !recordHistory && outcome.reply && outcome.reply.message.context;
      const latest = context && readHistory(scopeKey).findLast(
        (message) => message.role === 'assistant' && !(message.metadata || {}).streaming,
      );
      if (latest) {
        updateHistoryMessage(scopeKey, latest.id, (message) => ({
          ...message,
          metadata: { ...message.metadata, context },
        }));
      }
    } finally {
      activeRequests.delete(requestId);
    }
  });

  router.post('/api/chat/cancel', (req, res) => {
    const runState = activeTurn(req, res);
    if (!runState) return undefined;
    const { requestId } = runState;

    runState.cancelled = true;
    if (!runState.cancelEventSent) {
      runState.cancelEventSent = true;
      broadcastScope('agent_cancelled', {
        scopeWorkdir: runState.scopeWorkdir,
        agent: runState.agent,
        session: runState.session,
        requestId,
        deviceId: runState.deviceId,
      });
    }
    runState.abortController.abort();
    return res.json({ ok: true, requestId });
  });

  // Answers the question a turn is waiting on: `choices` holds the picked labels
  // of each question, `text` an answer in the user's own words.
  router.post('/api/chat/answer', (req, res) => {
    const runState = activeTurn(req, res);
    if (!runState) return undefined;
    const { ask } = runState;
    if (!ask || ask.id !== req.body.askId) {
      return res.status(409).json({ error: 'the question is no longer open', code: 'ASK_CLOSED' });
    }
    const text = String(req.body.text || '').trim();
    if (text) {
      if (!acceptsPrompt(text, res)) return undefined;
      ask.settle({ text });
    } else if (areChoices(ask.questions, req.body.choices)) {
      ask.settle({ choices: req.body.choices });
    } else {
      return res.status(400).json({ error: 'pick one of the offered choices' });
    }
    return res.json({ ok: true });
  });

  // Adds a message to the turn that is running instead of queueing it behind.
  router.post('/api/chat/steer', async (req, res) => {
    const runState = activeTurn(req, res);
    if (!runState) return undefined;
    const text = String(req.body.prompt || '').trim();
    if (!acceptsPrompt(text, res)) return undefined;
    const { agent, cancelled, running, scopeKey } = runState;
    // Only a solo user chat has a steerable foreground Codex turn. A hidden
    // Swarm member, an automatic reply or a compaction cannot take user input.
    const solo = runState.recordHistory === true && runState.session?.kind !== 'swarm';
    if (!cancelled && running && (agent.key !== 'codex' || solo)) {
      try {
        if (await steerAgent(agent.key, scopeKey, text)) return res.json({ ok: true });
      } catch (_err) {
        return res.status(502).json({ error: 'message delivery unknown', code: 'STEER_UNCONFIRMED' });
      }
    }
    return res.status(409).json({ error: 'the turn takes no message now', code: 'NOT_STEERABLE' });
  });

  router.post('/api/chat/tasks/stop', async (req, res) => {
    const scope = resolveAgentScope(req, res, {
      agentKey: String(req.body.agent || '').trim(),
      sessionId: String(req.body.sessionId || '').trim(),
      agentError: agentRequiredOrUnknownError,
    });
    if (!scope) return undefined;
    const stopped = await stopAgentTask(
      scope.agent.key, scope.scopeKey, String(req.body.taskId || ''),
    ).catch(() => false);
    if (!stopped) return res.status(404).json({ error: 'task not found', code: 'TASK_NOT_FOUND' });
    return res.json({ ok: true });
  });

  // Return the stored conversation for this work directory + agent + chat session
  // so any device in the same path/session shows the same chat.
  router.get('/api/history', (req, res) => {
    const agentKey = String(req.query.agent || '').trim();
    const requestedSessionId = String(req.query.sessionId || '').trim();
    const scope = resolveAgentScope(req, res, {
      agentKey,
      sessionId: requestedSessionId,
      agentError: agentRequiredOrUnknownError,
    });
    if (!scope) return;
    const { agent, workdir, contextKey, session: chatSession, scopeKey } = scope;
    // Only finalize a streaming bubble as stale when nothing is running OR queued
    // for this scope; a queued turn has a persisted awaiting bubble that is not
    // yet in runningScopes and must not be prematurely marked cancelled.
    if (!runningScopes.has(scopeKey) && !scopeChains.has(scopeKey)) {
      finalizeStaleStreamingHistory(scopeKey);
    }
    // `tail` returns only the newest messages, for a client checking a turn's
    // state rather than showing the conversation.
    const messages = readHistory(scopeKey);
    const tail = boundedInteger(req.query.tail, 0, 1, 1000);
    return res.json({
      agent: agent.key,
      workdir,
      session: sessionPayload(chatSession),
      messages: tail ? messages.slice(-tail) : messages,
      contextWindow: contextWindowFor(
        agent.key, getSettings(agent.key, scopeKey, contextKey).model,
      ),
      tasks: agentTasks(agent.key, scopeKey),
    });
  });

  router.get('/api/history/search', (req, res) => {
    const query = String(req.query.q || '').trim();
    const agentKey = String(req.query.agent || '').trim();
    if (!query) {
      return res.status(400).json({ error: 'q is required' });
    }
    if (agentKey && !getAgent(agentKey)) {
      return res.status(400).json({ error: `unknown agent: ${agentKey}` });
    }
    let workdir;
    try {
      workdir = requestWorkdir(req);
    } catch (err) {
      return sendWorkdirError(res, err);
    }
    const sessionNameFor = (matchAgentKey, sessionId) => {
      const contextKey = sessionContextKeyFor(matchAgentKey, workdir);
      const session = listChatSessions(contextKey).sessions.find(
        (item) => item.id === sessionId,
      );
      return session ? session.name : sessionId;
    };
    const includeScope = (matchAgentKey, sessionId) => {
      if (matchAgentKey.startsWith('group:')) return false;
      const contextKey = sessionContextKeyFor(matchAgentKey, workdir);
      const session = resolveChatSession(contextKey, sessionId);
      return !(session && session.kind === 'swarm');
    };
    const matches = searchHistory({
      workdir,
      query,
      agentKey,
      sessionNameFor,
      includeScope,
    });
    return res.json({ workdir, query, matches });
  });

  router.get('/api/history/export', (req, res) => {
    const agentKey = String(req.query.agent || '').trim();
    const requestedSessionId = String(req.query.sessionId || '').trim();
    const scope = resolveAgentScope(req, res, {
      agentKey,
      sessionId: requestedSessionId,
      agentError: agentRequiredOrUnknownError,
    });
    if (!scope) return;
    const { agent, session: chatSession, scopeKey } = scope;
    if (!runningScopes.has(scopeKey) && !scopeChains.has(scopeKey)) {
      finalizeStaleStreamingHistory(scopeKey);
    }
    const exportedAt = new Date().toISOString();
    const markdown = markdownForConversation({
      agentLabel: agent.label,
      sessionName: chatSession.name,
      messages: readHistory(scopeKey),
      exportedAt,
    });
    const fileName = `${safeDownloadName(agent.key)}-${safeDownloadName(chatSession.name, 'session')}.md`;
    return res.json({
      agent: agent.key,
      session: sessionPayload(chatSession),
      fileName,
      markdown,
    });
  });

  // Clear one chat session's history plus resumable CLI session so the next message
  // starts a new machine-side conversation. This does not touch project/worktree
  // files; Relay state and the CLI transcript are removed on a best-effort basis.
  router.post('/api/session/clear', async (req, res) => {
    const agentKey = String(req.body.agent || '').trim();
    const requestedSessionId = String(req.body.sessionId || '').trim();
    let workdir;
    try {
      workdir = requestWorkdir(req);
    } catch (err) {
      return sendWorkdirError(res, err);
    }
    if (agentKey) {
      const agent = getAgent(agentKey);
      if (!agent) {
        return res.status(400).json({ error: `unknown agent: ${agentKey}` });
      }
      const contextKey = sessionContextKeyFor(agent.key, workdir);
      const chatSession = resolveChatSession(contextKey, requestedSessionId);
      if (!chatSession) {
        return res.status(404).json({ error: 'session not found', code: 'SESSION_NOT_FOUND' });
      }
      const scopeKey = scopeKeyFor(agent.key, workdir, chatSession.id);
      if (runningScopes.has(scopeKey) || scopeChains.has(scopeKey)) {
        return res.status(409).json({
          error: 'session has a running turn',
          code: 'SESSION_BUSY',
        });
      }
      const cleared = await purgeSession(scopeKey, {
        agentKey: agent.key,
        workdir,
      });
      clearHistory(scopeKey);
      touchChatSession(contextKey, chatSession.id);
      return res.json({
        ok: true,
        agent: agentKey,
        workdir,
        session: sessionPayload(chatSession),
        cleared,
      });
    }
    let cleared = 0;
    for (const agent of listAgents()) {
      const contextKey = sessionContextKeyFor(agent.key, workdir);
      for (const chatSession of listChatSessions(contextKey).sessions) {
        const scopeKey = scopeKeyFor(agent.key, workdir, chatSession.id);
        if (await purgeSession(scopeKey, { agentKey: agent.key, workdir })) {
          cleared += 1;
        }
        clearHistory(scopeKey);
      }
    }
    return res.json({ ok: true, workdir, cleared });
  });

  return router;
};
