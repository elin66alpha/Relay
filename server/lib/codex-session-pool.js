'use strict';

const { createStdioAgentPool } = require('./stdio-agent-pool');

// The Codex app-server driver. stdio-agent-pool.js owns the process, the wire
// and the session cap; this file is only the protocol.
//
// `codex app-server` is JSON-RPC 2.0 on stdio like ACP, but its turn lifecycle
// is different in one way that shapes this file: `turn/start` returns as soon
// as the turn is *accepted*, and the turn ends later with a `turn/completed`
// notification. So the request only records the turn id (which cancellation
// needs) and the pool's turn is settled from the notification stream.
//
// Everything Relay configures except the sandbox can be set per turn, so a
// settings change never reopens anything. The sandbox is fixed when a thread is
// opened, which is what the runner passes as `fixedKey`.
const CLIENT_INFO = { name: 'relay', title: 'Relay', version: '1' };

// The decision vocabulary differs per approval request, and answering with the
// wrong token reads as a denial, so each is spelled out rather than guessed.
const APPROVAL_DECISIONS = {
  'item/commandExecution/requestApproval': { yes: 'accept', no: 'decline' },
  'item/fileChange/requestApproval': { yes: 'accept', no: 'decline' },
  execCommandApproval: { yes: 'approved', no: 'abort' },
  applyPatchApproval: { yes: 'approved', no: 'abort' },
};

function approvalTitle(params) {
  const command = params.command || (params.toolCall && params.toolCall.title);
  if (Array.isArray(command)) return command.join(' ');
  return command || params.itemId || 'tool call';
}

function threadOptions(req) {
  const options = { cwd: req.cwd };
  if (req.sandbox) options.sandbox = req.sandbox;
  if (req.approvalPolicy) options.approvalPolicy = req.approvalPolicy;
  if (req.model) options.model = req.model;
  if (req.serviceTier) options.serviceTier = req.serviceTier;
  return options;
}

function createCodexDriver(rpc, onAccountEvent) {
  function replayPending(turn) {
    const held = turn.pendingMessages;
    delete turn.pendingMessages;
    for (const message of held) rpc.replayMessage(message);
  }

  function trackBackgroundTasks(entry, item) {
    if (item.type === 'subAgentActivity' && item.agentThreadId) {
      if (['started', 'interacted', 'completed', 'interrupted'].includes(item.kind)) {
        rpc.backgroundTaskChanged(
          entry, item.agentThreadId, ['started', 'interacted'].includes(item.kind),
        );
      }
    } else if (item.type === 'collabAgentToolCall') {
      for (const [id, state] of Object.entries(item.agentsStates || {})) {
        rpc.backgroundTaskChanged(entry, id, ['pendingInit', 'running'].includes(state.status));
      }
    }
  }

  // Only the turn/start response carries the id, so a turn cancelled before it
  // arrives has nothing to interrupt yet — interrupt() is called again from
  // there. Without that, cancelling early would leave codex running the turn
  // until the pool gave up and dropped the whole session.
  function interrupt(entry, turn) {
    if (!turn.turnId || turn.interrupted) return;
    turn.interrupted = true;
    rpc
      .request('turn/interrupt', {
        threadId: entry.sessionId,
        turnId: turn.turnId,
      })
      .catch(() => {
        // The pool's grace timer drops the session if this does not land.
      });
  }

  return {
    async initialize() {
      await rpc.request('initialize', {
        clientInfo: CLIENT_INFO, capabilities: { experimentalApi: true },
      }, 15000);
      rpc.notify('initialized', {});
    },

    listSpaces(refreshWorkspaceMetadata = false) {
      return rpc.request('accountSession/list', { refreshWorkspaceMetadata }, 12000);
    },

    switchSpace({ sessionId, accountId }) {
      return rpc.request('accountSession/switch', { sessionId, accountId, allowBrowserLogin: false }, 30000);
    },

    readRateLimits() {
      return rpc.request('account/rateLimits/read', {}, 15000);
    },

    async listModels() {
      const data = [];
      let cursor;
      do {
        const page = await rpc.request('model/list', { cursor }, 8000);
        data.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor);
      // model/list still advertises tiers disabled by the host or workspace.
      // Older servers share the fast_mode policy across both accelerated tiers.
      const [features, policy] = await Promise.all([
        rpc.request('experimentalFeature/list', {
          names: ['fast_mode', 'ultrafast_mode'],
        }, 8000).catch(() => null),
        rpc.request('configRequirements/read', {}, 8000).catch(() => null),
      ]);
      const enabled = (name) => policy?.requirements?.featureRequirements?.[name] !== false &&
        !features?.data?.some((item) => item.name === name && item.enabled === false);
      const fast = enabled('fast_mode');
      const ultrafast = enabled('ultrafast_mode') && (policy?.supportsIndependentSpeedModes || fast);
      return { data, speedPolicy: { fast, ultrafast } };
    },

    readAccount(options = {}) {
      return rpc.request('account/read', {
        refreshToken: options.refreshToken === true,
      }, 15000);
    },

    async openSession(req) {
      if (req.resumeId) {
        try {
          const resumed = await rpc.request('thread/resume', {
            threadId: req.resumeId,
            ...threadOptions(req),
          });
          return { sessionId: resumed.thread.id, startedNew: false };
        } catch (err) {
          // Never silently continue through an account, policy or transport failure.
          if (!/unknown thread|(?:thread|rollout).*(?:not found|does not exist)|no rollout found/i.test(err.message)) throw err;
          // A stored thread codex no longer has. Start a fresh one rather than
          // failing the turn — the same recovery the per-turn runner did when
          // `exec resume` rejected the id.
        }
      }
      const started = await rpc.request('thread/start', threadOptions(req));
      const sessionId = started && started.thread && started.thread.id;
      if (!sessionId) throw new Error('codex returned no thread id');
      return { sessionId, startedNew: !!req.resumeId };
    },

    closeSession(entry) {
      // Releases codex's live state for the thread; the transcript stays on
      // disk so the next turn can resume it.
      return rpc.request('thread/unsubscribe', { threadId: entry.sessionId });
    },

    startTurn(entry, req, turn) {
      // A native wake can race this request. Its notifications cannot be
      // assigned until turn/start says whether the user's input was folded in.
      turn.pendingMessages = [];
      const params = {
        threadId: entry.sessionId,
        input: [{ type: 'text', text: String(req.prompt) }],
        cwd: req.cwd,
      };
      if (req.model) params.model = req.model;
      if (req.effort) params.effort = req.effort;
      if (req.approvalPolicy) params.approvalPolicy = req.approvalPolicy;
      if (req.serviceTier) params.serviceTier = req.serviceTier;
      rpc.request('turn/start', params).then(
        (result) => {
          // Only the id: completion arrives as a notification.
          turn.turnId = result && result.turn && result.turn.id;
          if (turn.cancelled) interrupt(entry, turn);
          if (entry.turn === turn) replayPending(turn);
          else delete turn.pendingMessages;
        },
        (err) => {
          const active = entry.turn === turn;
          turn.fail(err);
          if (active) replayPending(turn);
          else delete turn.pendingMessages;
        },
      );
    },

    async steer(entry, turn, text) {
      // Hold subsequent output until acceptance, including a turn/completed
      // arriving in the same stdout chunk. Only one steer can be in flight.
      if (!turn.turnId || turn.pendingMessages) return false;
      turn.pendingMessages = [];
      // If the connection drops the agent may already have read the message.
      // Retrying the original prompt alone would silently undo a correction.
      turn.emitted = true;
      try {
        const result = await rpc.request('turn/steer', {
          threadId: entry.sessionId,
          expectedTurnId: turn.turnId,
          input: [{ type: 'text', text }],
        }, 10_000);
        if (result?.turnId !== turn.turnId || entry.turn !== turn) return false;
        turn.onMessage({ type: 'note', text });
        return true;
      } catch (err) {
        if (err.code === 'AGENT_REQUEST_FAILED') return false;
        throw err;
      } finally {
        if (entry.turn === turn) replayPending(turn);
        else delete turn.pendingMessages;
      }
    },

    cancelTurn: interrupt,

    deleteSession(sessionId) {
      return rpc
        .request('thread/delete', { threadId: sessionId })
        .then(() => true, () => false);
    },

    handleMessage(msg) {
      const params = msg.params || {};
      // Every Relay tier runs with approvalPolicy "never", so these should not
      // arrive at all — but an unanswered request would hang the turn forever,
      // so they are answered from the runner's policy anyway. Anything else is
      // refused explicitly rather than answered with a shape codex cannot read.
      if (msg.id !== undefined) {
        const decisions = APPROVAL_DECISIONS[msg.method];
        if (!decisions) {
          rpc.replyError(msg.id, -32601, `unsupported method: ${msg.method}`);
          return;
        }
        const entry = rpc.sessionFor(params.threadId);
        const turn = entry && [entry.turn, entry.background].find((candidate) =>
          candidate && (!params.turnId || !candidate.turnId || candidate.turnId === params.turnId),
        );
        let approve;
        try {
          approve = !!(
            turn &&
            turn.onPermission &&
            turn.onPermission({ title: approvalTitle(params) })
          );
        } catch (_err) {
          approve = false;
        }
        rpc.reply(msg.id, { decision: approve ? decisions.yes : decisions.no });
        return;
      }

      if (msg.method === 'thread/closed') {
        rpc.sessionClosed(params.threadId);
        return;
      }
      if (msg.method === 'account/updated' || msg.method === 'account/rateLimits/updated') {
        onAccountEvent?.(msg.method);
        return;
      }
      const entry = rpc.sessionFor(params.threadId);
      if (!entry) return;
      // Child completion belongs to the turn that spawned it, even after that
      // turn ended. Track it before filtering traffic by the current turn id.
      if (msg.method === 'item/completed') trackBackgroundTasks(entry, params.item || {});
      const foreground = entry.turn;
      if (foreground && foreground.pendingMessages) {
        foreground.pendingMessages.push(msg);
        return;
      }
      const turnId = params.turnId || (params.turn && params.turn.id);
      const turn = [foreground, entry.background].find((candidate) =>
        candidate && (!turnId || candidate.turnId === turnId),
      );
      if (msg.method === 'turn/started') {
        if (!turn) rpc.startBackgroundTurn(entry, turnId);
        return;
      }
      if (!turn) return;
      switch (msg.method) {
        case 'item/agentMessage/delta':
          // Assistant text is the only thing that reaches the user, and it is
          // what makes a silent retry unsafe.
          turn.emitted = true;
          turn.onMessage({ type: 'delta', text: params.delta, itemId: params.itemId });
          return;
        case 'item/completed': {
          const item = params.item || {};
          if (item.type === 'agentMessage' && item.text) turn.emitted = true;
          turn.onMessage({ type: 'item', item });
          return;
        }
        case 'thread/tokenUsage/updated': {
          // `last` is the latest model request: the whole conversation it sent
          // plus what it wrote, i.e. what the context holds now.
          const usage = params.tokenUsage || {};
          turn.onMessage({
            type: 'context',
            used: usage.last && usage.last.totalTokens,
            size: usage.modelContextWindow,
          });
          return;
        }
        case 'turn/completed': {
          const status = (params.turn && params.turn.status) || 'completed';
          turn.finish({ stopReason: status, turn: params.turn });
          return;
        }
        case 'error':
          // A retryable error is codex telling us it is still working.
          if (params.willRetry) return;
          turn.fail(new Error((params.error && params.error.message) || 'codex error'));
          return;
        default:
      }
    },
  };
}

function createCodexSessionPool(options = {}) {
  const pool = createStdioAgentPool({ ...options, driver: (rpc) => createCodexDriver(rpc, options.onAccountEvent) });
  return {
    ...pool,
    readAccount(accountOptions = {}) {
      return pool.callDriver('readAccount', accountOptions);
    },
  };
}

module.exports = { createCodexSessionPool };
