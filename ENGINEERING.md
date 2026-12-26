# ENGINEERING.md

Engineering contract for this repository. Every agent reads this before any
change. It holds what Relay is, its modules, and the constraints on them, with
the reason for each. How agents work together in this workspace lives in
`AGENTS.md`; operational detail lives in `docs/handbook.md`.

## Purpose

Relay lets one person drive Claude Code, Codex, Cursor, OpenCode, Antigravity, and Hermes
running on their own machine from a Flutter client (mobile, Web, desktop) over
an authenticated HTTP/SSE backend.

## Scope

In:
- Solo chat per workdir + agent + session (max 8 sessions, Main undeletable), per-session agent controls.
- Swarms: multi-agent group chat with mention-driven waves (max hops `RELAY_SWARM_MAX_HOPS`); members may run on another Relay backend the app holds a credential for.
- Filesystem browse/upload/download under a sensitive-path denylist.
- SSH-style PTY terminal via single-use WebSocket ticket.
- Browser for pages on the backend's own localhost: a headless Chrome on the host streamed as frames, with touch/mouse/keyboard input sent back, via single-use WebSocket ticket.
- Quota/usage reporting, scheduled quota messages, keepalive; Web Push + FCM notifications.
- Linux/macOS/Windows backend install adapters; credential QR/file onboarding.
- Relay MCP (`mcp/`): a stdio MCP server through which a personal agent does what the app does (except wallpaper), signed in with the same encrypted credential JSON and password.

Out:
- Logging agents in from Relay. Reason: every credential is created on the host by the CLI itself.
- An approval UI for agent tool requests. Reason: approvals are answered from the configured permission tier. Claude's own questions (`AskUserQuestion`) and finished plans (`ExitPlanMode`) are not approvals and do reach the user, as a card in solo chat.
- Per-turn agent process spawning. Reason: all agents run in pooled live sessions.

## Architecture

Top-level layout. The client is `app/` and the backend is `server/`; every
script is under `scripts/` except the Node tools in `server/scripts/`.

| Directory | Holds |
|---|---|
| app/core | the `relay_core` Dart package: every screen, controller, test and asset (`lib/`, `test/`, `assets/`) |
| app/shell | the runnable Flutter app `relay`: `main.dart`, the app version, and the android, ios, linux, macos, windows and web platform projects |
| server | the Node.js backend, its tests, its Node tools (`scripts/`) and, on a deployed host, its generated state |
| mcp | `relay-mcp`, a dependency-free stdio MCP server that drives a backend over its HTTP API |
| scripts/install/{linux,macos,windows} | what users run to install and manage a backend; the linux and macos scripts forward to unix |
| scripts/install/unix | the one Linux/macOS implementation: update.sh, the setup menu, service scripts and the per-platform adapters in lib/ |
| scripts/release | release bundle builders (five relay-client assets, two relay-backend archives with bundled installers, and SHA256SUMS), version/documentation checks, Windows setup checks and a local Android signing fallback for a release draft |
| scripts/dev | local development helpers (build flow, backend restart, icon export, isolated demo screenshots for the English/Chinese READMEs and Chinese 9:16 phones, including localhost browser and workspace image preview, a real-browser smoke test of the Web client against the live backend, plus the Docker backend sandbox) |
| docs | handbook, install guides, security model, changelog, README screenshots |
| .github/workflows | CI on pull requests, an on-demand unsigned iOS IPA, and a manually prepared release draft that also builds the signed Android APK, uploads the signed iOS app to TestFlight and notarizes the macOS app, all from Actions Secrets (`apple_only` runs just the Apple part on any branch) |

| Module | Responsibility | Interface | Depends on |
|---|---|---|---|
| server/server.js | config, middleware, auth, scope queue, SSE fan-out, workdir presence, route context wiring, static Web; holds no feature logic | HTTP on PORT | lib/*, routes/* |
| server/routes/* | HTTP API per area (meta, push, fs, chat, group, sessions, quota, terminal, browser); group.js also orchestrates Swarm waves | factory(routeContext) -> express.Router | routeContext for anything with state or I/O; Node built-ins and argument-only lib/* helpers required directly |
| server/lib/agents.js | process-runner boundary | runAgent(agent, prompt, onEvent, {workdir, settings, sessionKey, onAsk}); onEvent receives progress, delta, segment, `context` ({used, size}) and `permission` (a plan was approved on this tier) events; steerAgent, agentTasks, stopAgentTask, agentCommands (Claude Code only); purgeSession | session pools, agent-options, model-discovery, cli-paths, json-store, workdir |
| server/lib/claude-session-pool.js | Claude Agent SDK sessions per scope | pool send/steer/tasks/stopTask/inspect/forget/shutdown; send resolves {result, sessionId, stderr, context} | Agent SDK, session-slots, bounded-integer |
| server/lib/stdio-agent-pool.js (+acp-, codex-session-pool.js) | shared JSON-RPC stdio pool + drivers. The ACP driver authenticates after initialize only when the caller passes authMethod, sends clientMeta, applies ordered config options, and lists models (listModels) when the caller passes those options; a command may add env | pool API, driver | child_process, session-slots, bounded-integer |
| server/lib/codex-workspaces.js | active ChatGPT login, opaque workspace keys, host-wide switch lock, model cache refresh | list, select, verifyTurn, refreshCatalog, namespace, agentKey | codex-session-pool, json-store |
| server/lib/session-slots.js | shared session cap, LRU eviction and idle timers; pool-supplied background-work and always-on policies (always-on keys are exempt from idle close, LRU eviction, and `maxLive`) | createSessionSlots; acquireSlot(key)/releaseSlot, pumpWaiters, clearIdleTimer/scheduleIdleClose, waiting | pool close callback |
| server/lib/always-on-sessions.js | in-memory registry of up to 3 always-on solo-chat sessions per backend, keyed by conversation scope key; cleared on restart | MAX_ALWAYS_ON, createAlwaysOnSessions, alwaysOnSessions (has, add, remove, list) | none |
| server/lib/sse.js | shared SSE negotiation, event writes and stream close | wantsStream, writeStreamEvent, endStream | none |
| server/lib/bounded-integer.js | bounded integer parsing with a fallback | boundedInteger | none |
| server/lib/cli-paths.js | where agent CLIs and Relay's Cursor files live: CLI lookup (PATH, then per-user fallbacks, cached a minute), Cursor's auth file and Relay's CURSOR_CONFIG_DIR; cliCommand turns a CLI into a shell-free `{cmd, args}`, resolving a Windows npm/pnpm `.cmd` launcher to the Node script or binary it wraps, and every CLI spawn goes through it | cliCommand, locateBin, resolveBin, commandExists, executableInPath, cursorAuthFile, CURSOR_CONFIG_DIR | none |
| server/lib/model-discovery.js | locate each CLI and read its model catalog, cached for a minute (including "not installed"); keep catalogs the CLI is asked for (Claude's SDK handshake, Cursor over ACP, `opencode models`, Hermes' configured model) in reported-models.json | discoverModels, clearModelDiscoveryCache, parseClaudeCatalog, parseCursorCatalog, parseOpenCodeModels, hermesModelOptions, recordReportedModels | child_process, json-store, cli-paths |
| server/lib/agent-status.js, diagnostics.js | agent install/auth state from stored CLI auth files (an installed agy with an unreadable keyring login remains usable and reports unknown login status; a missing CLI reports false; on macOS a Claude login in the Keychain counts, checked by attributes only); GET /api/diagnostics report | getAgentStatuses, clearAgentStatusCache; buildDiagnostics | agents, cli-paths, claude-credentials (agent-status); agent-status, tokens, workdir (diagnostics) |
| server/lib/claude-credentials.js | where Claude Code's OAuth login lives: `~/.claude/.credentials.json`, or the macOS login Keychain (`Claude Code-credentials`) when that file is absent on darwin; a refreshed token is written back to the place it was read from | createClaudeCredentialStore (read, readCreds, write, mtimeMs), macKeychain, parseKeychainAttributes, decodeKeychainSecret | child_process (`security`) |
| server/lib/machine-info.js | CPU model, memory and GPU names (probed once), used/total of every local disk (Linux /proc/mounts block devices, macOS / and /Volumes, Windows drive letters), live mainboard/SSD/CPU/GPU temperatures (each the average of its sensors) from Linux hwmon and nvidia-smi; GET /api/machine | machineInfo | os, fs, child_process (lspci, system_profiler, powershell, nvidia-smi) |
| server/lib/self-update.js | the backend's own version and its in-place upgrade: starts the host updater (the installed scripts/install/unix/update.sh with RELAY_DIR on Linux/macOS, scripts/install/windows/update.ps1 on Windows) in a process that outlives the restart; refuses a git checkout and a second run within ten minutes; output goes to `relay-update.log` in the OS temp directory | backendVersion, startBackendUpdate (via routeContext), updateCommand, UpdateError | child_process |
| server/lib/credential-file.js | encrypted relay.credentials.v1 payload for QR/file onboarding | encryptCredential | crypto |
| server/lib/agent-options.js / agent-settings.js | option validation and representation / persisted per-session settings | describeAgent, normalizeSettings, getSettings/setSettings | model-discovery, json-store |
| server/lib/agent-turn.js | one solo turn and the question it may be waiting on, background Claude/Codex/Antigravity turns, and the notification for a finished, failed or asking turn | runAgentTurn, responders, createBackgroundTurnHandler, createTaskCompletionNotifier | agents, history, sse |
| server/lib/group-turn.js | Swarm prompt building | parseMentions, deltaSince, buildGroupPrompt | none |
| server/lib/peer-client.js | another Relay backend's HTTP API for remote Swarm members: agents, sessions (restoring the peer's active session), one SSE turn in the runAgent contract, cancel; the peer token lives only in the client's closure | createPeerClient (via routeContext), normalizeBaseUrl, peerIdFor, splitMemberKey, PeerError | fetch (Node built-in) |
| server/lib/context-windows.js | last context window size each agent + model reported, so a conversation without a reply can still show its limit | recordContextWindow(agent, model, size), contextWindowFor(agent, model); GET /api/history returns it as `contextWindow` | json-store |
| server/lib/history.js, chat-sessions.js, groups.js, tokens.js | persistence | per-module load/save | json-store (history: own writer: background flush writes scope by scope in chunks, at most every ten seconds while a reply is only gaining text; a file that exists but cannot be loaded is renamed to `<file>.corrupt-<time>` before history starts empty) |
| server/lib/filesystem.js, workdir.js | path policy, streamed uploads under a byte cap, directory zip downloads | resolve/list/prepare, streamUploadToFile, sendDirectoryZip | tokens, fcm, cli-paths (denylist paths from their owners), machine-info (disks for `drives`) |
| server/lib/usage.js, quota-*.js | quota reporting (a Claude turn's own rate-limit events update the cached reading), schedules and sending them at a reset, Claude/Codex keepalive loops that also feed the reset watch (no polling) | buildUsageReport, schedule API, createQuotaScheduleRunner, createQuotaWatch, start{Claude,Codex}QuotaKeepalive | json-store, cli-paths, claude-credentials |
| server/lib/notify.js, push.js, fcm.js | notifications | notifyAll | subscription-store |
| server/lib/terminal-manager.js | resumable PTY per token; owns the server's WebSocket upgrade listener | createTerminalManager; attachServer(server, otherUpgrade) hands other paths to otherUpgrade before a 404 | node-pty, bounded-integer |
| server/lib/browser-manager.js | one headless Chrome/Chromium/Edge per token over `--remote-debugging-pipe`: JPEG screencast out, validated input in, loopback-only address bar; new loopback tabs navigate the streamed page; external HTTP(S) addresses go to the app (`open`) for confirmation | createBrowserManager (createTicket, handleUpgrade, attachClient, closeSession(tokenId), closeAll), findBrowser, launchPage (AbortSignal, closed promise), loopbackUrl | child_process, ws, cli-paths, bounded-integer |
| app/core/lib/core/backend | authenticated transport, SSE codec, API client, client-only demo HTTP client | ApiTransport, BackendClient, DemoHttpClient | http |
| app/core/lib/core/{models,storage,credentials,notifications,platform,widgets,i18n,theme,util,settings,download} | data models, cached stores, credential decode, platform adapters, shared widgets (agent icon, code block, wallpaper and acrylic surfaces), strings, theme and status colours, helpers, app settings and one device-local wallpaper (original file on native, bounded inline copy on Web), download progress | classes; AppSettingsController wallpaper/saveWallpaper; platform prepareWallpaper/storeWallpaperImage/loadWallpaperImage | core only |
| app/core/lib/features/chat | the main screen: solo chat, Swarm, and the drawer (machine card, Quota usage, Swarm, selectable agents with unavailable ones folded, and bottom Home/Browser/File System/Settings row) that opens every other screen | BotChatController, GroupChatController, screens | other lib/features, lib/core |
| app/core/lib/features/quota | quota state (QuotaController, one instance created in app/shell's main.dart and shared by the strip and usage screen) and QuotaStrip / QuotaUsageScreen (including Claude/Codex scheduled reset messages) | QuotaController, QuotaStrip, QuotaUsageScreen | lib/core |
| app/core/lib/features/{browser,cli_agents,filesystem,machines,settings,ssh} | screens + controllers per area; take BackendClient and callbacks, never BotChatController | widgets | lib/core (machines also cli_agents, settings, ssh) |
| app/shell/lib/main.dart | creates the shared controllers and starts the app | main() | app/core |
| scripts/install/unix | Linux and macOS install, setup menu and service scripts; lib/linux.sh (apt-get, PM2 and its `pm2 startup` systemd unit for boot) and lib/macos.sh (Homebrew, launchd; the backend LaunchAgent runs setup's `node` by absolute path with its folder first on PATH) implement the adapter functions listed in lib/common.sh, and nothing else differs between the two. The agent CLI menu takes agents, labels, login commands and install state from server/scripts/setup-status.js. update.sh skips a release the installation already has, stages it and runs `npm ci --omit=dev` in `.relay-update-new/`, swaps release trees whole and other release files one by one with the previous version in `.relay-update-old/`, restarts only the backend through the new release's `svc_restart_server`, and restores the previous version when the backend does not answer on its port within 30 seconds (or, on the next run, after an interruption) | update.sh, setup/start/stop/status/uninstall (run through scripts/install/{linux,macos}) | server/scripts, server/ecosystem.config.js, PM2/launchd |
| scripts/install/windows | Windows install/service adapter, command-line only: setup.ps1 is the same menu and six install steps (including open/isolated file access) as scripts/install/unix/setup.sh, over the operations in lib/setup.ps1; update.ps1 upgrades the installation in place (latest release checked against SHA256SUMS, or `-Archive <zip>`), restarting only the backend; it refuses while another process holds the folder or the backend port, moves the previous version aside on the same drive, removes `.js`/`.ps1` files a release no longer ships from its own folders (and the Setup.exe that releases up to 0.1.12 shipped), and puts the previous version back when installing fails or the new backend does not listen within 30 seconds. PID files (lib/common.ps1) record the process start time so a PID reused after a reboot is not mistaken for Relay. The backend runs through server/scripts/keep-running.js, which starts server.js again five seconds after it exits, and its logs are appended across restarts | setup/start/stop/status/update/uninstall | server/scripts, Windows Scheduled Task |
| scripts/dev/backend-sandbox | Ubuntu 24.04 Docker sandbox (`relay-sandbox`, non-root `relay`, `relay-sandbox-home` volume, host loopback `127.0.0.1:18787`) for testing Linux backend bundles and `update.sh` upgrades without colliding with the host backend | `sandbox.sh` (`build`, `install <tarball>`, `update [version]`, `shell`, `status`, `destroy`) | Docker, `scripts/install/unix` |
| mcp/index.js | stdio entry: decrypts the credential once, newline-delimited JSON-RPC loop; env `RELAY_CREDENTIAL` (JSON or path), `RELAY_CREDENTIAL_PASSPHRASE`, optional `RELAY_WORKDIR`, `RELAY_MCP_NAME` | stdin/stdout | mcp/lib/* |
| mcp/lib/{credential,protocol}.js | `relay.credentials.v1` decryption with the app's limits, refusing `*.trycloudflare.com`; MCP initialize/ping/tools/list/tools/call | decryptCredential; createMcpHandler | node:crypto |
| mcp/lib/{relay-client,tools,terminal}.js | HTTP/SSE client sending Bearer, `x-workdir`, `x-device-id`; 18 tools mapped onto `/api/*`; terminal over the ticket WebSocket | createRelayClient, createTools, runTerminal | Relay HTTP API only (never `server/lib`) |

Dependency direction: mcp -> Relay HTTP API (no code import of server/); server routes -> lib -> json-store; app/shell -> app/core; within app/core/lib, features/chat -> other features -> core. Nothing outside features/chat imports it, the other features import each other without cycles, and core imports no feature.

## Invariants

Constraints that hold across modules, each with its reason. Breaking one is an
architecture change (see Changes).

### Scope and concurrency

- A device stores its active workdir locally, one per machine, and sends it as
  `X-Workdir` on every request to that machine. There is no global backend
  workdir, and a path never goes to a backend it was not chosen on.
- A conversation is scoped by `workdir + agent + sessionId`. Each agent context
  supports at most eight named sessions; `Main` cannot be deleted or renamed
  because it preserves the legacy scope key and the original conversation from
  before named sessions existed.
- Turns in the same exact conversation scope serialize through `scopeChains`.
  Different sessions and different Swarm members may run concurrently.
- Agent controls belong to a conversation: model, effort, permission, and fast
  mode persist per `workdir + agent + sessionId`, shared by every device on that
  session. A new session copies the settings of the session it was created from;
  a session with no entry of its own falls back to Main's (the context key).
  Requests without a `sessionId` address Main, so older clients keep working.

### Agents and controls

- `server/lib/agents.js` is the process-runner boundary. Pass per-request state
  through `runAgent(..., { workdir, settings, sessionKey })`; do not add globals,
  because different conversation scopes run concurrently.
- `server/lib/agent-options.js` owns option validation and the SDK or
  protocol representation of each setting. `server/lib/agent-settings.js`
  persists normalized solo-chat settings.
- No agent runs one process per turn. All six keep a live session that turns
  are fed into. Every pool is a *cache*: the stored session id stays
  authoritative, so any scope without a live session cold-starts by resuming it
  and degrades to exactly the old per-turn behaviour. Do not reintroduce a
  per-turn `spawn` for an agent that has a pool, because it repeats CLI startup
  and cuts off background work when the process exits. Up to three solo-chat
  sessions per backend can be pinned **always-on** (`server/lib/always-on-sessions.js`,
  stored in backend memory only and cleared on restart): always-on scopes are
  exempt from idle close and LRU eviction and sit outside each pool's `maxLive`
  cap (ordinary sessions keep their full cap); toggling never spawns or restarts
  a CLI process and stays out of agent settings / `optionsKey`.
  - `server/lib/claude-session-pool.js` — one Agent SDK process per scope.
    Settings resolve to SDK options (`claudeSdkOptions`) rather than argv.
    Model, effort, permission, Fast mode and Ultracode change on the running
    process through control requests before the next turn. Only what the SDK
    fixes at start (`allowDangerouslySkipPermissions`, `allowedTools`), or a
    change it refuses or leaves unanswered for ten seconds, restarts the
    process with `resume`.
    Claude also runs turns nobody sent (a background task finishing, or resume
    after one was cut off), which end in a `result` too: a turn settles only on
    the result whose `user_message_uuids` name the message it pushed. Running
    background tasks keep a process from idle eviction. A turn Claude starts
    while idle is a background turn: in solo chat it becomes a reply of its
    own, queued on the scope and stopped by Stop like any turn, once it
    writes text. A message pushed while it runs may be folded into it; the
    result naming that message then ends both.
    A message the user adds to a running turn (`steer`) is pushed the same way:
    Claude reads it after its current tool call and it is quoted in the reply
    where it was read, or it runs as a turn of its own when the turn was already
    ending. Stop takes back what Claude has not read (`cancelAsyncMessage`,
    which the SDK does not document).
    `inspect` starts a process that never gets a prompt, without hooks or MCP
    servers, to read the model and slash command lists; it costs no tokens.
  - `server/lib/stdio-agent-pool.js` — the shared pool for the CLIs that
    speak line-delimited JSON-RPC on stdio. It owns the process, the wire, the
    session cap, idle eviction and cancellation; a `driver` supplies the
    protocol. One process per agent hosts *all* of that agent's scopes, since
    each session carries its own `cwd`, so a large startup cost is paid once
    instead of once per chat. Antigravity adds one isolated worker per session.
    - `acp-session-pool.js` — the ACP driver (opencode, hermes, cursor, agy). Settings apply
      over the protocol (`acpSessionOptions`) with no restart. Capabilities from
      `initialize` gate optional calls: hermes has no `session/close`, so an
      evicted session is simply dropped. Because `agy acp` closes its update
      stream at the end of `session/prompt`, `agyPool` watches the worker's
      `LanguageServerService` trajectory (`GetCascadeTrajectory`) while idle to
      stream background turns woken by timers, subagents, or background commands
      through the same history/SSE/Stop handler as Claude and Codex, answers
      waiting interactions (`HandleCascadeUserInteraction`) or cancellations
      (`CancelCascadeInvocation`), and filters out background steps that `agy`
      replays at the start of the next user `session/prompt`. A user turn waits
      again for background work after applying settings, before replacing turn
      callbacks. Pending interaction replies recheck turn ownership before
      emitting more events; a failed prompt resumes idle watching. Trajectory
      discovery failures back off for at least five seconds.
      Reasoning text (`agent_thought_chunk`) is never shown; each stretch of
      it becomes one `Thinking…` progress line (`acpEventEmitter`), because
      Cursor's Grok can think 20s+ between visible replies.
    - `codex-session-pool.js` — the codex app-server driver. `turn/start`
      returns as soon as the turn is *accepted*; the turn is settled by the
      later `turn/completed` notification. Everything except the sandbox applies
      per turn (`codexSessionOptions`), and the sandbox is what the runner
      passes as `fixedKey` so a change reopens the thread — still resuming the
      same conversation, without respawning the process.
      A solo user turn can accept `turn/steer` with its expected turn id.
      Buffer notifications during acceptance so the quoted correction precedes
      its effect. Never retry an uncertain delivery or steer an automatic turn.
      Relay enables `multi_agent_v2` and `wake_on_agent_messages` only in its
      app-server process, so child-agent mail can wake an idle root thread
      (verified with Codex 0.169.0; wake is an upstream experimental feature).
      Unsolicited `turn/started` opens a background turn, surfaced in solo chat
      through the same history/SSE/Stop handler as Claude. Notifications wait
      for the `turn/start` response before being assigned by turn id, since
      user input can either join an automatic turn or start a separate one.
      `subAgentActivity` tracks child work before turn-id filtering: its
      completion still names the original parent turn. That work prevents
      idle close, bounded by the turn timeout since its last activity when a
      completion is missing; the hard session cap still prefers idle sessions
      without child work. Ordinary background shell exits do not wake Codex.
  - Claude's questions and finished plans go to the user (`claudeToolGate` in
    `agents.js`, `onAsk` in `agent-turn.js`), only in a solo turn whose client
    sent `interactive: true`. One question is open at a time, it lives in
    memory with its turn, and it is in the history entry (`metadata.ask`) and
    in every `agent_ask` event, so any device can answer and a reconnect shows
    it again. After 30 minutes, and at once in turns nobody watches (Swarm,
    scheduled, background, older clients), Claude is told that nobody is there
    and decides or stops. Waiting does not count toward the turn's time limit.
    Approving a plan picks the tier it runs on and saves it for the session.
  - Relay answers the agents' approval requests from the configured tier,
    because there is no approval UI to route them to. The runner's policy
    answers yes or no; translating that into each protocol's vocabulary is the
    driver's job (`allow_once` vs `accept` vs `approved`). ACP approvals pick
    `allow_once` over `allow_always`, because Cursor persists an "always" into
    the host user's own CLI allowlist.
  - `runAcpAgent` in `agents.js` is the shared runner for opencode, hermes, agy, and
    cursor, which differ only by their pool and their entries in the option
    tables. Cursor's binary is `agent`; its pool passes `authMethod:
    cursor_login` because the CLI rejects a session until that call.
    - Cursor applies a model and its parameters to the whole process and
      persists each choice into its config as the CLI's default. Relay's
      Cursor therefore runs with its own `CURSOR_CONFIG_DIR`
      (`server/cursor-config/`, override `RELAY_CURSOR_CONFIG_DIR`) so it never
      changes the host user's `~/.cursor`, and every distinct
      model + effort + fast choice gets its own process (`cursorPoolFor`);
      scopes with the same choice share one. A scope whose choice changes is
      forgotten in its old process and resumes in the new one.
    - Settings are ACP config options in the parameterized model picker
      (`clientMeta: { parameterizedModelPicker: true }`): the model first,
      since choosing it resets its parameters, then its thought-level option
      as effort and `fast`. `agent --list-models` ids are not accepted over
      ACP. The catalog comes from `cursor/list_available_models` (no session
      needed), recorded through `recordCursorCatalog` in `model-discovery.js`
      at startup, after a CLI update, and on picker opens at most every ten
      minutes. Cursor emits no context usage, so the app hides the meter.
  - `refreshAgentModels` uses the same schedule for Claude, whose models with
    their effort levels, Auto support and Fast mode come from `inspect` (an
    alias is stored as the full id it stands for, so a saved choice never moves
    to another model), for OpenCode, whose list is `opencode models` (free models change on OpenCode's side, and it includes
    every provider configured on the host), and for Hermes, whose picker
    shows only the host's configured model as `default`. `acpSessionOptions`
    never sends `default` to Hermes, so it keeps running that model.
- `agent-options.js` marks each model with an optional `group` the picker lists
  on a second page: Cursor models other than Auto, Grok and Composer are `paid`
  (the Cursor plan covers only those; the rest bill prepaid usage), and a
  Claude or Codex model is `legacy` when a newer version of its family exists or
  its family has no model in the newest major generation. Ids of unknown shape
  stay on the first page. A grouped model stays valid everywhere; Swarms list
  only first-page models.
- Deleting or clearing a conversation goes through `purgeSession`, not
  `clearSession`: for a pooled agent it also requests CLI-side transcript
  deletion on a best-effort basis. Cursor has no delete command, so Relay
  removes `<CURSOR_CONFIG_DIR>/acp-sessions/<id>` itself. Use `clearSession` only for the internal
  stale-session retry.
- Antigravity uses `agy acp --process-per-session` through the existing ACP pool.
  The CLI must support this flag; isolated workers keep concurrent conversations'
  settings separate. Models come from `agy models` on the catalog refresh
  schedule. Multiple effort variants become one model with a separate effort
  picker ordered low → max like the other agents; ACP config options apply the model before `thought_level`. Saved
  variant model ids migrate to the corresponding model and effort. Permissions use ACP's `default` mode with Relay
  refusing requests by default, or approving them in the `bypass` tier. Host login
  uses `agy acp --login`; cli-paths owns the token path used by status and the file
  API denylist. Purge closes and forgets the session; CLI transcript deletion is
  unavailable and transcripts remain on the host. Because `agy acp` does not emit
  ACP `usage_update` notifications, Relay queries `GetCascadeTrajectory` on the
  local language servers in parallel after each turn (read-only; the worker that ran
  the turn holds it, so nothing is loaded into another process) and reads `contextWindowMetadata.estimatedTokensUsed` and `maxContextTokens` from
  the latest `generatorMetadata` entry to emit `{ type: 'context', used, size }`.
  Quota reads `RetrieveUserQuotaSummary` from a running CLI language server on
  loopback using the HTTP port logged at the head of each live ACP worker log (pid in
  the file name, never crowded out) plus the 12 newest CLI logs, and falls back to
  `agy -p /usage --output-format json` (which executes the `/usage` slash command
  headlessly with zero model turns or token cost) when no language server is
  running. All returned subscription buckets (including separate Argon limits)
  appear in the usage page; each quota's `label` is the shortened
  model group and its `window` (`5h`/`weekly`) is localized by the app, with the shared cache/stale
  handling; the agy cache lives 5 minutes,
  and concurrent reads of any source share one in-flight fetch. In the solo-chat
  composer strip, Antigravity displays a short prompt directing the user to
  Quota usage instead of querying or rendering individual quota meters. No
  scheduler is added for agy.
- Claude Code defaults to the `bypass` tier and `medium` effort. An isolated
  install offers neither `bypass` nor `auto`, because both let commands leave
  the workspace, and defaults to `acceptEdits`. `auto` on a model without it
  runs as `acceptEdits`.
- A failed turn keeps what was already written, ends with the reason and
  carries `errorCode`; an API error, a refused command and an expired login
  must never be stored as a normal reply.
- Fast mode is a control for Claude Code, Codex, and Cursor and defaults off.
  A Claude model whose Fast mode cannot work carries `noFast` with the reason,
  and the app shows the switch off and disabled.
  Claude receives a `fastMode` settings override; Codex receives an explicit
  `serviceTier` of `default`, `priority` (legacy `fast`) or `ultrafast` on every
  turn. The app uses the selected model's speed choices from `model/list`
  filtered by feature flags and workspace policy. Cursor receives `fast`
  `true` or `false` for every model that has the option.
- Ultracode is a separate on/off control for Claude Code, not an effort level,
  and defaults off. On, `claudeSdkOptions` sends `ultracode` with
  `enableWorkflows` (workflows are off by default on Pro) and, on the
  `acceptEdits` tier only, pre-approves the `Workflow` tool, because that tier
  refuses it and Relay has no approval UI. `groups.js` drops it from Swarm
  members: a workflow answers in a background turn, which a Swarm does not
  receive.
- Claude and Codex models and their reasoning levels come from structured CLI
  metadata, with cached and static fallbacks. Do not reintroduce binary
  string scanning for model ids, because it can mistake a model-name
  prefix for a supported model and loses per-model reasoning choices.
- `describeAgent` and `getSettings` are hot paths for option refreshes and every
  turn, so keep them free of subprocesses and per-call file reads.
  `model-discovery.js` re-locates a CLI at most once a minute and caches the
  result (including "not installed"); `agent-options.js` caches
  `models-extra.json` by mtime. A CLI update calls `clearModelDiscoveryCache`,
  which is what makes new models appear at once.
- `GET /api/agents` returns all six known agents with install/auth/usability
  state, in the order Claude Code, Codex, Cursor, OpenCode, Antigravity, Hermes. Claude and
  Cursor require their CLI login (Cursor also accepts `CURSOR_API_KEY`). Codex reports its active app-server auth mode,
  including managed ChatGPT, API-key, external-token, and host-managed provider
  modes; OpenCode and Hermes credentials are managed on the host and become
  selectable when installed.
- Every credential is created on the backend host by the CLI itself. Relay does
  not log an agent in. `server/lib/agent-status.js` reads stored auth state.
  Relay reports no login deadline because every supported CLI refreshes its
  tokens. An explicit credential recheck
  uses `account/read` with `refreshToken: true` on the shared Codex app-server.
  `account/rateLimits/read` supplies window percentages and reset times.
  Only an unsupported method permits the legacy Codex HTTP quota read.
  Relay delegates Codex credential refresh to the CLI, including keepalive.
  Claude's credentials come through `server/lib/claude-credentials.js`, which on
  macOS reads and writes the login Keychain; the first read asks the Mac's
  desktop session to allow `security` access. A token or account identity value must never
  reach Relay's API or app, because agent credentials and account details stay
  on the backend host rather than being shared with every connected device.

### Codex workspaces

- `GET /api/codex/workspaces` uses experimental `accountSession/list` for
  the active login only. `POST /api/codex/workspaces/switch` takes Relay
  `fromId` and `id`, validates membership again and calls `accountSession/switch`
  with browser login disabled. Only opaque ids, kinds, ordinals and availability
  reach clients. Private `codex-workspaces.json` stores local ids by fingerprint.
- The switch is host-wide. Reject it during Codex work, including queued turns,
  Swarms and child work. Check the optional `X-Codex-Space` on writes and
  validate the active login before resuming a bound turn. The original space
  keeps the legacy `codex` key. Others use `codex:<opaque id>` for session
  lists, settings, CLI threads and history. Search and reset schedules filter
  by active space. A local Codex Swarm member stays bound to its first space.
  Workdirs, files and the Swarm transcript remain shared on the host.
- On change, release Codex pins, clear model and quota state, and broadcast
  `codex_workspace_changed`. SSE ready also carries `codexSpaceId`. The
  Flutter controller discards stale responses and queued sends, reloads
  conversations and resets quota. The picker appears above the composer
  only when the active login has multiple spaces.

### Backend modules and persistence

- `server.js` drops `SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY` and `ANTIGRAVITY_*`
  from its own environment at startup (`dropLoginSessionEnv` in
  `lib/cli-paths.js`), before anything spawns an agent. `pm2 start/restart
  --update-env` and `pm2 save` keep the calling shell's variables for good, and
  agy treats the SSH ones as an SSH login: it then keeps its token in a file
  instead of the keyring the host's own agy uses, and looks logged out.
  `SSH_AUTH_SOCK` stays for git over SSH.
- Each route factory receives through `routeContext` everything that holds state
  or does I/O: server state, persistence, processes, caches, and the helpers
  `server.js` builds. Tests replace those. A route requires directly only Node
  built-ins, npm packages, and `lib/*` helpers that compute from their arguments
  (SSE writers, Swarm prompt building, settings validation). When a route
  destructures a new helper, add it to the context in `server/server.js`.
- Use `server/lib/json-store.js` for JSON state: cached reads, atomic replace,
  and owner-only file permissions. Do not create ad hoc read/modify/write stores.
- A generated state file may accept a `RELAY_*_FILE` absolute-path override so
  its module is testable without touching deployment state. When adding one to a
  file that the file API denies, take the path from the owning module rather than
  rebuilding it in `server/lib/filesystem.js`.
- New notifications should go through `server/lib/notify.js`, which fans out to
  configured Web Push and FCM channels.
- Chat prompt payloads and generated Swarm prompts are capped by
  `PROMPT_MAX_BYTES`. Preserve that validation in every chat path.

### Relay MCP

- `mcp/` is another client of the HTTP API, like the app: it requires nothing
  from `server/` at runtime and has no npm dependencies, so a bot clones the
  repository and runs `node mcp/index.js` on another machine (Node 22+). Every
  rule (auth, scope queue, session cap, path denylist) stays in the backend.
- It signs in exactly like the app: the encrypted credential JSON and its
  password, decrypted in the MCP process. A Quick Tunnel `baseUrl` is refused
  because it changes on every cloudflared restart.
- The workdir lives in the MCP process and travels as `x-workdir`, so a bot
  switching workdir never moves another device.
- Agent turns are asynchronous: `relay_chat`/`relay_swarm_chat` wait at most
  `waitSeconds` on the SSE reply, then return a requestId. The backend does not
  cancel a turn when its client disconnects, and `relay_task` reads the result
  from history (`<requestId>:assistant`, or ids prefixed by the requestId in a
  Swarm), so polling survives MCP restarts and dropped connections.
- Every session-scoped call names its session, resolved to the active one when
  the bot gives none. The settings routes take a missing `sessionId` as Main, so
  passing it on would change a session the bot is not talking to.
- MCP never sends `interactive`: a bot reads a question or a plan as the reply
  and answers with its next message, so no turn waits on a bot that may not poll.
- Not mapped: wallpaper, push/FCM registration, multi-machine switching (one
  MCP entry per backend), token management, always-on sessions, the localhost
  Browser, backend updates, the slash command list, the app's local screens, and
  Swarm members on other machines (MCP holds no other machine's credential to
  send, so their turns end with `PEER_NOT_LINKED`).

### Client boundaries

- `app/core/lib/core/backend/api_transport.dart` is the shared authenticated
  transport.
  Reuse it instead of duplicating base URL, bearer token, device headers, or
  error handling.
- Credential decryption and large history decoding stay off the UI isolate.
  File preview classification, image validation and NUL scanning share the
  text decoder's `compute` path; ICO previews check embedded PNG/DIB dimensions
  against the same pixel cap as other images.
- `MachineCredentialsStore`, `DeviceIdStore`, and `WorkdirStore` use static
  caches because multiple instances exist. Every new write path must invalidate
  the corresponding cache.
- The shared `/api/events` stream is workdir-aware and has an idle timeout so a
  dead connection reconnects. Preserve scope filters when adding events.
- `GET /api/history?tail=N` returns only the newest N messages (an older
  backend ignores it and returns all). Use it where the app checks a turn's
  state on a timer, as the background-turn check does, and never where it shows
  the transcript.
- `isPhoneOrTablet` (`core/platform/platform_capabilities.dart`) is the one
  rule for a touch device with a soft keyboard: Android or iOS, natively or in
  a mobile browser. The terminal key bar, Enter-to-send, the Browser's touch
  mode, the drawer's edge swipe, and desktop/Web-only file drag-and-drop
  (`supportsFileDrop`) all follow it.

### Files, Swarms, and side conversations

- The file API accepts absolute paths and is filesystem-wide by default, but
  always applies the precise sensitive-path denylist and optional
  `RELAY_FS_ROOTS` allowlist in `server/lib/filesystem.js`.
- A Swarm owns one canonical transcript and private resumable sessions per
  member. A round runs in waves: within a wave, summoned members run one after
  another in mention order, each planned right before it runs so its delta
  includes replies already given earlier in the same wave. A delta starts after
  the member's last reply that its session holds: a failed reply (`errorCode`)
  never reached the session, and a reply older than the member's
  `memberConfigs[key].resetAt` (set server-side when a work-tree change or a
  re-added remote member replaces its session) is gone with it, so such a
  member is fed the transcript again rather than answering without it. The human's
  `@mentions` open wave one; a human message that mentions no one goes to the
  member who spoke last (`lastSpeaker`), and is refused with `GROUP_NO_MENTION`
  before any member has spoken. `@mentions` inside a member's reply summon the next
  wave (skipping any member that already ran after that reply in the same wave),
  bounded by `RELAY_SWARM_MAX_HOPS` (default 3, 0 disables) since two members
  naming each other would otherwise never stop; members still named after the
  last allowed wave come back as `group_done.unsummoned`, which the app shows
  above the transcript. A member never summons itself,
  and a failed or cancelled turn summons no one. One round runs at a time per
  Swarm: a second message to that Swarm is refused (`GROUP_BUSY`), while
  different Swarms run independently (tracked per group id in
  `GroupChatController`), and the Swarm history reports the running round
  (`runningRequestId`) so a reopened screen still offers Stop. The send request
  stays open for the whole round, so when it drops or times out
  (`NETWORK_*`) the app reloads history and treats the message as sent if the
  backend recorded it; it also reloads the open Swarm whenever the event
  stream reconnects, since a missed `group_done` would leave Stop showing. The
  app shows a member as working until its reply is complete, with its newest
  progress lines (`group_agent_progress`, broadcast also for rounds a streaming
  client such as relay-mcp started), folded under the finished reply; Swarm
  reply text is not streamed. A round sends one task notification, named after
  the Swarm, when it ends without being stopped, and member turns send none; a
  backend's hidden swarm session turns (`kind: 'swarm'`) send none either, since
  the coordinating backend notifies for the round. Clearing a Swarm asks for
  confirmation, because it also resets every member's session.
- Swarms are stored bucketed by workspace in `groups.json`, while
  `GET /api/groups` lists every Swarm on the backend regardless of the device's
  current solo-chat directory and every group route resolves a Swarm by id
  across buckets; Swarm events (`group_message`, `group_done`,
  `group_cancelled`, `group_agent_*`) omit `scopeWorkdir` so any device viewing
  the Swarm sees them. Each machine's default work directory (`GET /api/workdir`
  `defaultDir`) is used as the Swarm form's default (rather than the device's
  last-used directory). Work directories are validated on creation and on change
  (`POST /api/groups/workdir`, refused with `GROUP_BUSY` while a round runs),
  which resets only the affected members' sessions (purging local member
  sessions, or creating new peer sessions and deleting the old ones with
  rollback on failure). Each member's prompt states its own machine and work
  directory, every other member's machine and work directory, and that it cannot
  read or edit files on another machine.
- A Swarm member is a local agent key or a remote member `<peerId>:<agentKey>`
  on another Relay backend (B); `peerId` is the first 12 hex digits of the
  SHA-256 of B's normalized `baseUrl`, not the credential's machine id, which
  is random per generated credential. When two members share an agent label,
  local members also append `(<hostname>)` alongside remote members'
  `(<peer name>)`; mentions accept readable `@<peer-slug>:<agent>` handles in
  addition to `@<peerId>:<agent>` (nicknames keep working and win). A mention
  matches the key, handle, label or nickname written right after `@` in any
  script and needs no space after it (`@架构师看一下`); the longest match wins,
  and peer slugs keep non-ASCII letters. `POST /api/groups/members` keeps the
  stored config of a member the request sends no config for, so a client that
  only changes members (relay-mcp) resets nobody; the Swarm form sends an
  emptied stored config as `{}` to clear it. The Swarm
  record keeps `peers` (`name`, `baseUrl`) and each remote member's B `workdir`
  and dedicated `sessionId`; a peer no member references is dropped. A remote
  turn is the same runAgentTurn with only `runAgent` replaced by B's
  `/api/chat`, so history, events, mentions and Stop need no second path. Remote members use B's own model/effort/permission. B is used
  only through its existing API, so B needs no change and may be older.
- B's token never reaches A's disk: the app sends `peers: [{ baseUrl, token }]`
  in each Swarm request that reaches B, and A keeps it in memory for that
  request only — not in `groups.json`, history, events, responses, errors or
  logs (guarded by `server/test/group-peer.test.js`). Holding B's credential is
  what authorizes a device to run B's members; there is no other pairing. A
  member without a credential in the request ends its turn with
  `PEER_NOT_LINKED`; unreachable/refused peers end it with `PEER_UNREACHABLE`/
  `PEER_UNAUTHORIZED`; the other members still run.
- Peer Swarm sessions: `POST /api/sessions` accepts `kind: 'swarm'` (advertised
  on `GET /api/sessions` via `features: ['swarm-sessions']`). Swarm sessions are
  hidden from `GET /api/sessions`, have their own cap (32 per context, separate
  from `MAX_SESSIONS` 8), never become active on create or `touchChatSession`,
  still resolve by explicit id for `/api/chat`, delete and clear, and are
  excluded from history search. When B advertises `swarm-sessions`, `peer-client`
  skips active-session save/restore; against older peers, `peer-client` uses a
  process-wide reference-counted guard per `(peer, agent, workdir)` so
  concurrent rounds capture B's active session on 0→1 and restore it on 1→0.
- The SSH terminal exchanges the bearer credential for a short-lived,
  single-use WebSocket ticket. Never put the bearer token in a socket URL,
  because URLs can expose it through access logs. A token record owns one
  resumable PTY, which runs with the full permissions of
  the backend OS user and is not constrained by the file API denylist. Keep its
  bundled `RelayTerminalMono` family as xterm's primary font: using generic
  `monospace` can produce overly wide character cells in Chromium. Pin `xterm` in `app/core/pubspec.yaml` to `TerminalStudio/xterm.dart#231` (commit `25bc19e`) so text input includes `viewId` on Windows until a pub.dev release ships the fix.
- The Browser follows the terminal's ticket model and owner (one per token
  record, replaced by a newer viewer, kept 10 minutes after the viewer leaves).
  Chrome is driven over `--remote-debugging-pipe`, never a debugging port,
  because a loopback port would let any local user drive it. The viewport is
  the picture's own logical size, so pointer positions are sent unscaled;
  Android/iOS (native or Web) set `mobile` for touch events and mobile layout.
  Frames are acked only after they are written to the viewer's socket, so a
  slow link or no viewer pauses rendering instead of queueing frames. Chrome's
  `OverscrollHistoryNavigation` stays disabled: a horizontal drag the page is
  slow to claim otherwise navigates back. Only the address bar is limited to
  loopback hosts; page navigation is not, since sign-in and CDNs need it.
  Token revocation closes its browser and invalidates its tickets immediately.
  Closing synchronously aborts startup or kills the browser; CDP requests time
  out after 10 seconds. Backend shutdown waits at most three seconds for browser
  exit and temporary-profile cleanup, including retries for locked files, and
  rejects new browser tickets and viewers as soon as shutdown starts.

### Client packaging

  are addressed with `package: 'relay_core'` or a `packages/relay_core/`
  prefix. `app/shell` adds only the platform projects and `main.dart`.
- `.github/workflows/ci.yml` runs the verification commands on pull requests.

## Features

| Feature | Module | Status |
|---|---|---|
| Solo chat + sessions | routes/chat, routes/sessions, agent-turn, features/chat | active |
| Chat links (solo chat only: Markdown links to web addresses open the system browser after a confirmation showing the full URL; file links, workdir-relative or absolute, open the file preview or browser; other schemes and plain-text paths stay inert) | features/chat chat_links, features/filesystem | active |
| Session rename (every session except Main) | routes/sessions, chat-sessions, features/chat drawer | active |
| Always-on sessions (up to 3 solo-chat sessions per backend in memory; exempt from idle close, LRU eviction, and per-pool caps; chat header pin toggle and Home list with jump-to-session and unpin; hidden against older backends returning 404) | always-on-sessions, session-slots, agents, routes/sessions, core/models/always_on_session, core/backend, features/chat | active |
| Message Copy (all settled replies) and Edit (user messages: text back into the composer, nothing rewritten) | features/chat | active |
| Claude's questions and plan approval as a card in solo chat: one tap for a single choice, or type an answer; a plan is approved together with the permission tier it runs on; push alert when no device has the workspace open | agents (claudeToolGate), agent-turn, routes/chat (`/api/chat/answer`), core/models/chat_message, chat/ask_card, chat/bot_chat_controller | active |
| Codex workspace picker and separate solo sessions | codex-workspaces, routes/meta, chat/codex_space_picker, bot_chat_controller | active |
| Codex model speed tiers and official quota windows | agent-options, model-discovery, codex-session-pool, usage, chat/agent_controls, quota | active |
| Send now: a queued message goes into a running Claude or Codex turn | claude-session-pool, codex-session-pool (steer), routes/chat (`/api/chat/steer`), chat/bot_chat_controller, chat/bot_message_bubble | active |
| Background task list for Claude Code (count beside the context meter, shown only while tasks run; Stop per task) | claude-session-pool (tasks, stopTask), routes/chat, chat/bot_chat_screen | active |
| Slash command menu for Claude Code (typing `/` lists and filters the commands of the CLI, the user, the project and plugins) | agents (agentCommands), routes/meta (`/api/agent-commands`), chat/chat_input_bar | active |
| Per-session agent controls (model/effort/permission/fast, and Ultracode for Claude Code) | agent-options, agent-settings, chat/agent_controls | active |
| Model picker second page (bottom link): Cursor models outside its plan (`paid`), Claude/Codex models a newer one replaced (`legacy`); Swarms list first-page models only | agent-options, chat/agent_controls, chat/swarm_form_dialog | active |
| Live Claude models (names, effort levels, Auto and Fast availability from the CLI's handshake) and OpenCode models (`opencode models`: free models plus providers configured on the host) and a Hermes model page showing the host's configured model | agents (refreshAgentModels), model-discovery, agent-options | active |
| Cursor agent over ACP (design under Invariants, "Agents and controls") | agents, acp-session-pool, stdio-agent-pool, agent-options, agent-status, model-discovery, usage, routes/meta, cli_agent, chat/agent_controls, chat/context_meter | active |
| Antigravity (`agy`) over ACP with isolated session workers, streaming and resume; separate model/effort controls, context usage meter (`GetCascadeTrajectory`), host OAuth, approval tiers and subscription quota (`RetrieveUserQuotaSummary` + headless `/usage` fallback) | agents, acp-session-pool, stdio-agent-pool, agent-options, model-discovery, agent-status, cli-paths, filesystem, usage, cli_agent, agent_icon, features/chat/context_meter, features/quota | active |
| Background Claude and Antigravity turns, and Codex child-agent completion replies | claude-session-pool, acp-session-pool, codex-session-pool, stdio-agent-pool, agents, agent-turn (createBackgroundTurnHandler) | active |
| Conversation context usage (used / window above the composer) | session pools, agents, agent-turn, context-windows, routes/chat, chat/context_meter | active |
| Swarms | routes/group, groups, group-turn, chat/group_chat_* | active |
| Swarm members on other machines (form groups agents by machine from Settings → Machine credentials; remote members show their machine name; the app sends the peer credential per request) | routes/group, groups, peer-client, core/backend, core/models/group, chat/swarm_form_dialog, chat/group_chat_* | active |
| Filesystem (pinned breadcrumbs including Windows UNC shares, parent row/swipe navigation, new folder creation via `POST /api/fs/mkdir`, initial-load retry, desktop and desktop-Web drag-and-drop upload overlay (`supportsFileDrop`, `dev.relay.app/file_drop` on Linux/Windows/macOS and HTML5 drag events on Web), and settled download status cleared on workspace switch or leaving the screen; `GET /api/workdir/browse` reports `drives`, the disks the machine page lists (Windows drive letters; `/` plus mounted disks on Unix), empty when isolated; with more than one, the first breadcrumb opens a menu that switches between them) | routes/fs, filesystem, features/filesystem, core/download, core/platform | active |
| Workspace navigation (Home shows up to five recent workspaces; File System shows up to five in one compact, horizontally scrolling row, and selecting a tag switches the active workspace and displayed directory; Home current directory opens the file browser; the chat title opens WorkspacesPage (current workspace, up to seven other recent ones that switch and return to the chat, File System pinned at the bottom); selecting a different recent directory on Home switches the workspace, scoped to its machine and ignoring stale refreshes) | features/chat home_navigation_page, bot_chat_screen, features/filesystem | active |
| File preview (read-only, first 512 KiB of UTF-8 text, highlighted, rendered Markdown without embedded images and source-first past 20k chars with toggle; images up to 20 MiB / 40 MP) | features/filesystem, core/widgets/code_block | active |
| Chat attachments (upload to `<workdir>/.relay/uploads/`, path appended to the draft; upload `mkdir=1` for workdir-relative paths) | routes/fs, filesystem, core/backend, features/chat | active |
| SSH terminal | routes/terminal, terminal-manager, features/ssh | active |
| Browser (drawer bottom row, between Home and File System): a page on the backend's localhost rendered by headless Chrome and streamed as JPEG frames; touch (phones) or mouse (desktop) input, a text bar for soft keyboards, auto-accepted dialogs shown as notices; new loopback tabs navigate the streamed page and external web links require confirmation on the device; the loading overlay notes that only localhost and 127.0.0.1 open; `RELAY_BROWSER` overrides the browser path; setup step 1 runs server/scripts/check-browser.js (the backend's findBrowser) and reminds how to install one when none is found | routes/browser, browser-manager, terminal-manager (upgrade), core/backend, features/browser, features/chat drawer | active |
| Quota + schedules + keepalive | usage, quota-*, features/quota (QuotaUsageScreen schedule dialog) | active |
| Notifications (Web Push, FCM) | notify, push, fcm, core/notifications | active |
| Device-local wallpaper with acrylic surfaces (behavior under Verification) | core/settings, core/widgets, features/settings, features/chat | active |
| Tutorial (Home and Settings entry, and the credential screen's deploy guide): a searchable article list grouped by category, one Markdown article per feature in `app/core/assets/tutorial/{en,zh}/<slug>.md` with title/category/order/summary/keywords front matter; the list comes from the asset manifest, so a new file is a new article | features/settings/tutorial_screen, features/chat home, features/machines credentials | active |
| Demo mode (client-only simulated backend for `https://demo.relay.invalid` via `DemoHttpClient`, welcome screen "Try the demo", "Demo mode" banner with "Exit demo", attachments, SSH, Browser, automatic update checks and push registration disabled, author GitHub link on welcome and About) | core/backend/demo_http_client, core/backend/api_transport, core/models/machine_credential, core/widgets/author_contact_link, features/machines, features/chat, features/settings | active |
| Machine details hardware card (CPU, memory, GPU, temperatures refreshed every 10 s while the page is open) | machine-info, routes/meta, features/machines | active |
| Credential onboarding | server/scripts/create-credential, core/credentials, features/machines | active |
| One backend setup for Linux and macOS: extract the shared tarball and run its root `./install.sh` for six steps including the open/isolated file access choice and the port. Setup uses apt-get and PM2 on Linux (offering to start at boot) or Homebrew and launchd on macOS. On every OS the network mode defaults to Tailscale on a tailnet, a Quick Tunnel install warns that its URL changes, and setup names the folder Relay is already installed from. The bundled `scripts/install/unix/update.sh` verifies and applies upgrades | scripts/install/unix | active |
| App update (at start-up and from Settings → Check for updates: compares with the latest GitHub release, then downloads its asset and hands it to the system: Android package installer, Windows replaces the app folder and restarts, Linux opens the .deb, macOS unpacks in Downloads; iOS only reports, Web updates with its backend) | features/settings (update_check, app_update), features/chat (start-up call) | active |
| Backend update (Machine details shows the backend version and, when a release is newer, Update and restart; `POST /api/backend-update`, `version` in `GET /api/machine`; host entries are the bundled Unix update.sh and Windows `update.cmd`; an update that has not changed the version after ten minutes says it did not finish) | self-update, routes/meta, scripts/install/unix/update.sh, scripts/install/windows/update.ps1, features/machines | active |
| Relay MCP for personal agents (stdio; status, chat/task/steer/cancel, background tasks, history, sessions, agent options/settings/update, workdir, files, Swarms, usage, quota schedules, machine, terminal) | mcp | active |

Deprecated features stay listed until their code is deleted, then the row is
removed.

## Verification

Command lines are automated. The rest are manual checks in the app or on the host; a precondition in parentheses must hold first.

The user confirmed manual acceptance of the rebuilt Web filesystem and workspace
navigation on 2026-11-09.

- `dart format --output=none --set-exit-if-changed app/core/lib app/core/test app/shell/lib` with Flutter's pinned Dart SDK -> no files changed
- `flutter pub get --enforce-lockfile` in both `app/core` and `app/shell` with Flutter 3.44.8 -> exit 0 without changing the lock files
- `node scripts/release/check_versions.js`, `node scripts/release/check_docs.js` and `node --test scripts/release/*.test.js` -> exit 0
- `(cd app/core && flutter analyze --no-pub)` and `(cd app/shell && flutter analyze --no-pub)` -> "No issues found!"
- `(cd app/core && flutter test --no-pub)` -> "All tests passed!"
- `node scripts/dev/readme_screenshots.js docs/farrari.png` (Web build present) -> fourteen English/Chinese README screenshots (home and chat at 1440×960; mobile chat, Swarm, files, settings and tutorial at 800×1640) in `docs/screenshots/`, using an isolated demo backend with the Ferrari wallpaper.
- `node scripts/dev/readme_screenshots.js docs/farrari.png --mobile-zh` (Web build present) -> ten Chinese demo screenshots (home, chat, empty chat, Swarm, files, browser, image preview, machine details, quota usage and settings) in `docs/screenshots/mobile-zh-9x16/`, each 1080×1920 (9:16), with translated demo conversations and the README wallpaper settings; quota capture waits for all usage queries to finish.
- `node scripts/dev/web_smoke.js` (Web build present, `relay-server` running on `RELAY_TEST_URL`, default `http://127.0.0.1:8787`) -> exit 0, every check `PASS`: home, chat, files, browser and settings at 1440×960 and 400×820 with no console errors, page errors, failed requests or HTTP ≥ 400, one real Claude Code reply on desktop, screenshots in `~/playground/relay-web-test/shots/`, and no `relay-web-test` token or `[web-test]` session or Swarm left afterwards.
- Settings → Wallpaper: Replace image and Remove wallpaper controls appear above the preview and adjustment controls.
- Settings → Wallpaper: choosing or removing an image updates the preview before Save; import/processing displays a spinner.
- Settings → Wallpaper: one opacity slider controls the current theme, and moving it updates the preview before Save.
- Settings → Wallpaper: entering blur (0-30) or tint (0-100) updates the preview before Save; an out-of-range number displays the allowed range as an error and leaves the preview unchanged.
- Settings → Wallpaper: the preview remains visible while the keyboard is open.
- Settings → Wallpaper: Save commits one shared image, both theme opacity values, blur and tint; reopening the page shows those saved values.
- Native wallpaper storage: the original file appears under the app support `wallpaper/` directory after Save, and the previous copy is deleted.
- Switching agents keeps the same wallpaper image.
- With a wallpaper, chat chrome and both message bubbles apply the saved tint (default 55%) over the saved blur (default 6), and no blur or tint shows outside a surface's rounded corners.
- Android overscroll on wallpaper pages shows the glow edge effect and list items keep their size.
- With a wallpaper, chat, home and Swarm headers, banners, home cards and the drawer machine tile use acrylic surfaces; the composer surface extends to the screen bottom behind the gesture bar.
- With a wallpaper, every other pushed page (File System, Quota Usage, Settings, ...) displays blurred wallpaper under a 72% tint and solid content.
- An empty chat with a wallpaper displays neither an agent icon nor "Start chatting" text; removing the image restores solid surfaces and that placeholder.
- `(cd server && git ls-files '*.js' | xargs -r -n1 node --check)` -> exit 0
- `npm --prefix server run lint` -> exit 0, no problems reported
- `node --test server/test/usage-backoff.test.js` -> repeated usage queries without a Claude login log once, then retry when the credential file appears. The test uses a temporary home and simulates an empty macOS Keychain.
- `npm --prefix server test` -> "# fail 0"; includes browser startup/shutdown and token-revocation cleanup, ACP settings/background serialization, cancellation during interactions, prompt-failure recovery and trajectory-discovery backoff.
- `(cd server && node --test test/codex-workspaces.test.js test/codex-usage.test.js test/quota-schedules.test.js)` verifies workspace locks, isolation, rate-limit privacy and schedule selection. Flutter's `ask_and_steer_test.dart`, `agent_controls_test.dart` and `quota_usage_screen_test.dart` cover cross-device switching, steering, speed choices and usage.
- `(cd server && node --test test/codex-session-pool.test.js test/agents.test.js test/agent-turn.test.js)` -> "# fail 0"; covers automatic Codex turns, child-work idle retention, turn-id isolation, cancellation, completed-item text and background reply delivery.
- `npm --prefix server audit --omit=dev --audit-level=high` -> no high or critical production dependency vulnerabilities
- `(cd server && node --test test/group-peer.test.js)` -> "# fail 0"; covers a remote member's turn, cancel forwarded to the peer, PEER_NOT_LINKED / PEER_UNAUTHORIZED / PEER_UNREACHABLE with the other members unaffected, mentions in both directions, nothing created on a failed add, and the peer token absent from state, history, events, responses and logs.
- (Two backends A and B, the app holding both credentials) New swarm on A lists B's usable agents under B's name; adding B's Claude creates a "Swarm: <name>" session on B while B keeps its previous active session; `@<B's Claude>` replies in A's transcript labelled "Claude Code (<B name>)"; Stop during that reply stops it on B; on a device without B's credential the member chip shows "This device is not connected to that machine".
- `npm --prefix mcp test` -> "# fail 0"; `server/node_modules/.bin/eslint -c server/eslint.config.js mcp` -> exit 0
- (Backend running, a credential made with `npm --prefix server run credential -- --label <bot>`) `RELAY_CREDENTIAL=<json> RELAY_CREDENTIAL_PASSPHRASE=<password> node mcp/index.js` answers `tools/list` with 18 tools; `relay_status` lists the agents, `relay_terminal` with `echo ok` returns `ok`, and a `relay_chat` that outlasts `waitSeconds` returns `running` and then `done` from `relay_task`.
- On Windows, `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/release/test_windows_setup.ps1` -> setup contract passed, without host service changes; a bundle missing `server/scripts/setup-status.js` reports an incomplete extraction, repeated `.env` rewrites keep non-ASCII comments byte-for-byte, a bundle's `runtime\node` leads PATH ahead of the user PATH, and the user PATH sync appends CLI folders and the bundled Node once, keeps `%VARIABLES%` unexpanded, skips an unchanged rewrite and is undone by uninstall (registry access stubbed), `Start-RelayProcess` called with captured stdout returns while the started process keeps running and writing its log, and a PID file whose start time does not match (a PID reused after a reboot) or a PID-only file naming a process other than node/cloudflared is not treated as running and is not killed by Stop-RelayProcess.
- Windows backend ZIP (`scripts/release/package_windows_backend.ps1`): entries use `/`, dependency trees come first and the top-level `.cmd` launchers last, so a partly extracted folder has no `setup.cmd` yet; the bundle contains no `Setup.exe` and `bundle-info.json` has no `setupGui` field.
- Windows release bundle: `setup.cmd` provides install/reinstall, CLI selection, Web on/off, open/isolated file access, all four network modes, status, token create/delete/list/re-show, an agent terminal with the backend's PATH, and uninstall with retained backend state; Web and API share Node. Setup appends folders holding an agent CLI, and the bundled Node when the host has none, to the user PATH, records them in `%LOCALAPPDATA%\Relay\user-path.json`, and uninstall removes only those.
- `(cd server && node -e "require('node-pty')")` -> exit 0
- (Chrome, Chromium or Edge on the host) `(cd server && node --test test/browser-manager.test.js)` -> "# fail 0" with no test skipped: a real headless browser moves a slider by touch drag and clicks by mouse.
- (Backend host serving a page on `localhost:<port>`) Drawer → Browser on a phone outside the backend's network: typing `<port>` opens the page laid out at phone width; dragging a slider moves it without scrolling or going back, dragging elsewhere scrolls, and the keyboard bar types into a focused field (Chinese IME included). Submitting while disconnected keeps the typed text for reconnection. On desktop the page fills the window at desktop layout, hover effects follow the mouse, and the wheel scrolls. `example.com` in the address bar shows "Only localhost and 127.0.0.1 addresses can be opened."; leaving and reopening within 10 minutes shows the same page.
- `(cd app/shell && flutter build web --no-pub --pwa-strategy=none --no-web-resources-cdn)` -> exit 0, `app/shell/build/web/index.html` exists; `app/shell/build/web/assets/FontManifest.json` lists `packages/relay_core/RelayTerminalMono`
- `(cd app/shell && flutter build linux --release --no-pub)` -> exit 0, `app/shell/build/linux/x64/release/bundle/relay` exists on Ubuntu with GTK and libsecret development files installed
- `./scripts/release/package_linux_desktop.sh` on Ubuntu 22.04 after the Linux build -> an amd64 `.deb` and checksum in `build/release/`, with the desktop launcher and hicolor icons; installation adds Relay to the applications menu.
- (Ubuntu desktop with an unlocked GNOME Keyring) a test machine credential survives an app restart and is removed when deleted.
- `(cd app/shell && flutter build apk --debug --no-pub)` -> exit 0 without a release signing key
- CI runs the backend suite on Linux with Node 22 and 24 and on Windows and macOS with Node 24; it builds the Linux desktop client on Ubuntu 22.04 and the latest Ubuntu runner, packages the Ubuntu 22.04 build, and builds the Windows desktop client, an unsigned iOS client and the macOS client.
- `(cd app/shell && flutter build apk --release --no-pub)` -> fails naming `android/key.properties` when it is missing; with it, `apksigner verify --print-certs` on the APK shows the SHA-256 that `.github/workflows/release.yml` (`EXPECTED_ANDROID_CERT`, also checked against the keystore alias with `keytool` before the build) and `scripts/release/add_signed_android.sh` (`expected_cert`) expect
- Tutorial: `node scripts/release/check_docs.js` reports every article missing in the other language and every unresolved link; `app/core/test/tutorial_test.dart` checks that every article parses with the same slugs and orders in both languages, that search needs every query word and ranks title hits first, and that the list, search and an article link work on screen. Changing a feature updates its article in both languages.
- Drawer → Home works while an agent turn is running, even when every agent is busy; the turn keeps running on the backend and shows again on return. Covered by `app/core/test/chat_cancel_test.dart`.
- iOS: with the app in the background, finish a turn from another client; on reopening, the chat shows it without pressing refresh (`onAppResumed` reconnects events and pulls history once; `app/core/test/workdir_switch_test.dart`). Desktop and Web focus changes reconnect nothing; only a return through hidden/paused does (`app/core/test/machine_switch_test.dart`).
- Home: tapping the current workspace opens File System; tapping a recent workspace selects it. While refreshing, directory actions are disabled; switching machines clears recent directories immediately and late responses from earlier refreshes cannot replace the list or enable a previous machine's directory action.
- Home and File System show at most five workspaces in backend recency order. File System keeps them in one compact horizontally scrolling row above the breadcrumbs, with folder-name labels and full-path tooltips; tapping a tag switches the active workdir and displays its directory, while navigating through folders or breadcrumbs only browses. An unavailable recent-workspace list does not prevent file browsing. Covered by `app/core/test/home_navigation_page_test.dart` and `app/core/test/file_system_screen_test.dart`.
- Solo chat: tapping the chat title opens Workspaces with the current workspace and up to seven other recent ones; choosing one switches the workdir and returns to the chat, and File System stays pinned at the bottom. Covered by `app/core/test/home_navigation_page_test.dart`.
- Drawer: every session except Main has a rename button; a new name shows in the list and the chat header without changing the active session.
- Always-on sessions: header pin toggles on/off (hidden on 404 backends), 4th pin returns 409 `ALWAYS_ON_LIMIT` with the limit SnackBar, Home lists pinned sessions below Recent workspaces with tap-to-open (workdir + agent + session) and trailing unpin, and toggling never restarts Claude. Covered by `server/test/always-on-sessions.test.js`, `server/test/session-slots.test.js`, `server/test/sessions-route.test.js`, `server/test/claude-session-pool.test.js`, and `app/core/test/always_on_sessions_test.dart`.
- Solo chat links: tapping a workdir-relative file link with a `:3` line suffix in a finished reply opens that file's preview; `file:` links accept an empty host or `localhost` and ignore URI query/fragment metadata; a directory link opens File System there; a missing file shows "The file does not exist or is not accessible."; `[x](https://…)` shows "Open in browser?" with the full URL and launches only on Open; `javascript:` links do nothing. Coverage: `app/core/test/chat_links_test.dart`.
- Solo chat: a settled message shows Copy; a user message also shows Edit, which puts its text in the composer and sends nothing.
- File browser: pinned path breadcrumbs, the `..` parent row, and swiping right navigate up directories; tapping a UTF-8 text file shows its contents (Markdown files up to 20,000 characters render by default without loading embedded images and toggle to source; larger Markdown opens as source) and tapping a supported image (JPG, PNG, WebP, GIF, BMP, ICO up to 20 MiB and 40 million pixels) renders a zoomable preview; a non-image file containing a NUL byte or an oversized/malformed image shows "Cannot preview this file."; past 512 KiB text shows "Only the first 512 KiB is shown."
- File browser on Android 9 and earlier: Download saves to `Android/data/dev.relay.app/files/Download` with no permission prompt; on Android 10+ it saves to Download and a duplicate name is reported as MediaStore saved it (`name (1).ext`).
- File browser on Web: picking or dropping a file over 100 MB shows the size message without the tab reading the file.
- Windows desktop: on a 1920×1080 screen at 150% scaling the first window fits above the taskbar with the composer visible.
- File browser on iOS: Download saves to the app's Documents folder, shown in Files → On My iPhone → Relay. Against a backend older than the client, New Folder reports that the backend is too old instead of an HTML page.
- File browser: Windows UNC breadcrumbs keep the server and share as one absolute root; after an initial workdir request fails, Refresh retries it without leaving the screen. Regression coverage lives in `app/core/test/file_system_screen_test.dart` and `app/core/test/home_navigation_page_test.dart` (including delayed responses across machine switches).
- Solo chat + → Attach file: the file appears as `<workdir>/.relay/uploads/<yyyyMMdd-HHmmss>-<name>` and its relative path is appended to the draft, nothing sent.
- On a fresh Linux or macOS host, extracting `relay-backend-linux-macos-v<VERSION>.tar.gz` and running its root `./install.sh` starts Step 1/6 in the extracted directory. An installed copy upgrades with `./scripts/install/unix/update.sh`, preserving `server/.env` and tokens, dropping files the release no longer ships from its trees and restarting only the backend (the tunnel keeps its URL). `node --test scripts/release/installer-upgrade.test.js` -> 8 pass: a mismatched checksum changes nothing; the latest release already installed changes nothing; a failed `npm ci` changes nothing; a backend that does not answer is replaced by the previous version, restarted; an interrupted swap is undone by the next run; macOS rewrites the backend LaunchAgent with an absolute `node`, Linux re-registers only `relay-server` with PM2.
- `node --test scripts/release/unix-setup.test.js` on Linux or macOS -> 9 pass: the asked port reaches `PORT` and the tunnel arguments; Tailscale is the default network mode on a tailnet; a backend registered from another folder opens the menu with the `RELAY_DIR=... update.sh` command instead of installing; on a systemd host Linux setup registers `pm2 startup systemd` through sudo. Tailscale mode (4) binds only the detected tailnet IP. Native-only installs use its HTTP address; Web uses the configured HTTPS proxy origin in both PUBLIC_BASE_URL and the credential. Setup returns to the network menu on missing or invalid Tailscale output. A Quick Tunnel install prints Step 1/6 to 6/6 with the same titles on both platforms and starts PM2 on Linux, both LaunchAgents on macOS; choosing Isolated at Step 4/6 writes `RELAY_WORKSPACE_ROOT=<install>/workspace` and creates the directory, Open leaves it empty.
- Linux or macOS setup → 5 (Install agent CLIs): lists Claude Code, Codex, Cursor, OpenCode, Antigravity and Hermes with ✔ installed / ✘ not installed matching `GET /api/agents` `installed` (`node server/scripts/setup-status.js --agents`; coverage `server/test/setup-status.test.js`); Enter installs nothing; each installed pick prints its login command.
- Setup menu → 9 with a Quick Tunnel on Linux, macOS or Windows: the QR carries the tunnel's current URL, read from the newest of the PM2, LaunchAgent or `<install>/logs` tunnel logs. Coverage: `server/test/create-credential.test.js`.
- A Windows backend that exits starts again within five seconds (server/scripts/keep-running.js). Coverage: `server/test/keep-running.test.js`.
- Machine details: Enter SSH comes first, then a card with the machine name, CPU model with thread count, memory, one row per GPU, and one row per disk as `<mount>  <used> used / <total> total` matching `df` on the host.
- Machine details temperatures: at most four tiles in the order Mainboard, SSD, CPU, GPU, each the average of that part's sensors (Linux; other systems show only GPU via nvidia-smi or "No readable temperature sensors"); a tile changes within 10 s of a temperature change.
- Machine details status text has no Backend online, timeout, quota watch, transfer limit, token, runtime counter or Web build lines.
- Settings → Check for updates: on the latest version it shows "You are on the latest version, <version>"; when GitHub's latest release tag is higher, Android, Windows, Linux and macOS show a "Version <tag> is available" dialog with Later and Update, while iOS and Web show "Version <tag> is available on GitHub Releases"; offline it shows "Could not check for updates. Try again later." The same dialog appears once at app start when a release is newer, and nothing appears otherwise. Coverage: `app/core/test/app_update_test.dart`.
- (A release newer than the installed app) Update downloads with a progress bar, then: Android opens the package installer and the app restarts on the new version with its machines kept; Windows closes the app, replaces its folder and starts the new version; Linux opens the .deb in the software installer; macOS leaves the new Relay.app unpacked in Downloads. On Windows the replacement is `relay-client-update.ps1` (UTF-8 with BOM) beside the downloaded ZIP in `%TEMP%`, started through `cmd start` because Windows PowerShell runs nothing without a console (Dart's detached mode); it imports `$PSHOME`'s Archive module, and failures go to `relay-client-update.log` beside it. Coverage: `app/core/test/app_update_test.dart` runs the real replacement on a Windows host (skipped elsewhere). 0.2.0 and 0.2.1 Windows clients cannot update themselves and need 0.2.2 installed by hand. Not yet run against a real release.
- (A release newer than the backend, installed from a release bundle) Machine details shows "Relay backend <version>" and "Update to <tag> and restart"; confirming shows "Updating the backend…", then "Backend updated to <tag>" within ten minutes, with `server/.env`, tokens and chats unchanged and a Quick Tunnel URL unchanged; the updater's output is in `relay-update.log` in the OS temp directory. A backend started from a git checkout answers 409 `UPDATE_UNSUPPORTED`. When the version has not changed after ten minutes of polls, the app says "The backend update did not finish" and names `relay-update.log`. Coverage: `server/test/self-update.test.js`, `app/core/test/machine_details_screen_test.dart`; the Windows updater was run against a fixture installation and a local ZIP (old backend killed, trees replaced, `.env` kept, backend restarted), Linux and macOS not yet run against a real release.
- `grep -rn "import '\.\./chat/\|features/chat/" app/core/lib/features --include=*.dart | grep -v '^app/core/lib/features/chat/'` -> no output
- `grep -rn "features/" app/core/lib/core --include=*.dart` -> no output
- After a reply in solo chat with Claude Code, Codex, OpenCode, Antigravity, or Hermes, the line above the composer ends with `<used> / <window>` (e.g. `42k / 200k`); `<window>` reads `?` until that agent + model has replied once.
- A new or cleared conversation shows `0 / <window>`; one whose replies predate the feature shows `? / <window>`; with Cursor active the line is absent.
- (Cursor signed in on a Premium plan) Quota Usage lists Cursor after Codex. The Cursor card shows plan `Premium` and one weekly remaining percent with a reset time. While Cursor is the active agent, the composer strip shows that same percent. Scheduled messages stay Claude Code and Codex only.
- (Cursor signed in on the host with `agent login`) Within a minute of backend start, `server/reported-models.json` holds a `cursor` list of plain ids (`default`, ...); Cursor's model picker shows those names with Auto selected, a model with effort levels shows its effort choices, and the model page has the Fast switch.
- (Cursor signed in) Two Cursor conversations with different models or effort answer at the same time; `ps -ef | grep 'agent acp'` shows one process per distinct choice.
- (Cursor signed in) After Cursor turns in Relay, `model` and `permissions.allow` in `~/.cursor/cli-config.json` are unchanged, and `~/.cursor/acp-sessions/` gains no directory.
- Deleting a Cursor session in the drawer removes its directory under `server/cursor-config/acp-sessions/`.
- (Backend host) With invalid JSON in `server/chat-history.json`, start the backend: chat history is empty, the backend log has a `[history]` warning, and `server/chat-history.json.corrupt-<time>` holds the original bytes.
- Model page: a model with `group` `legacy` (Claude Code, Codex) or `paid` (Cursor) in `GET /api/agent-options?agent=<key>` is listed only behind the bottom link, whose label shows how many there are; every other model is on the first page. Choosing a model on the second page saves it and returns to chat; reopening shows "Current: <model>" under the link. A Swarm member's model dropdown lists only first-page models.
- (Claude Code) Ask "use AskUserQuestion to ask me which of two colours to use": the reply shows the question with one button per choice and the composer says "Type your own answer…". A tap, or a typed message, closes the card and the same turn goes on; the question and the answer stay in the reply. Reopening the page while the question is open shows it again. With the workspace closed on every device, a push says the session needs an answer. Coverage: `server/test/agents.test.js`, `server/test/agent-turn.test.js`, `server/test/chat-route.test.js`, `app/core/test/ask_and_steer_test.dart`.
- (Claude Code on Plan only) Ask for a small plan: the plan shows formatted above "Carry out this plan? Pick a permission:"; a choice starts the work and the session's permission is then that tier.
- (Claude Code) Send a second message while a reply runs and tap Send now: it is quoted in the running reply, or in a reply of its own when the turn was ending, and is not sent again.
- (Claude Code) Ask it to run `sleep 90` in the background: after the reply a task count shows beside the context meter; tapping it lists the task and Stop ends it.
- (Claude Code) Typing `/` lists commands, further letters filter them, and a tap or Tab puts the name in the composer without sending. Other agents show no menu. Coverage: `app/core/test/command_menu_test.dart`.
- (Claude Code) Change model, effort or permission between two turns: `ps -o pid` of the session's `claude` process stays the same; only a change from or to Bypass may restart it.
- Claude Code's Effort page starts with an Ultracode switch, off by default; other agents' pages have none. Turn it on with a model that has Extra high, permission Auto-accept edits, and ask for a workflow of two tiny agents: the turn ends, then a background reply brings the result. Reopening the page shows the switch still on.
- Within a minute of backend start, OpenCode's model page lists exactly the ids `opencode models` prints on the host, each as model name over provider; a provider added to the host's OpenCode config appears after the next picker open more than ten minutes later, or after Update CLI.
- Hermes shows a Model entry; its page lists one choice, the name `hermes config get model.default` prints, with the provider under it.
- `GET /api/agents` lists keys in order `claude`, `codex`, `cursor`, `opencode`, `agy`, `hermes`. Cursor is usable only when the `agent` binary is installed and the host auth file has both tokens, or `CURSOR_API_KEY` is set. The response does not contain the token.

- (Antigravity installed and signed in) Select Antigravity, send two turns, stop a
  running turn, and resume after backend restart: the scope retains its conversation,
  context occupancy and window size (`<used> / <window>`) update after each turn,
  clearing resets to `0 / <window>`, and switching models updates the active model's
  window. Quota Usage reports Antigravity's three model groups
  and five quota buckets even when no language server is running prior to the query,
  labelled like Claude and Codex as model plus window (`Gemini 5 小时`, `Gemini 本周`,
  `Claude/GPT 5 小时`, `Gemini 4 Argon 本周`), 5 hours before the week, while the
  composer strip displays the short Quota usage prompt without querying or showing
  individual meters.
  Two sessions with different models use isolated workers; the selected model and
  permission policy apply to each session. The file API rejects the agy OAuth file.

## Milestones

| Milestone | Completion criteria | Status |
|---|---|---|
| 0.1.11 | `node scripts/release/check_versions.js` prints "Release versions match: 0.1.11"; the What's new entries (English and Chinese) hold 1-3 highlights plus short other-change lines; Antigravity appears in agent controls and quota views with host credentials protected | done (released 2026-11-10) |
| 0.1.12 | `node scripts/release/check_versions.js` prints "Release versions match: 0.1.12"; the dependency updates deferred from 0.1.11 land on the 0.1.12 branch with CI green: Firebase and flutter_secure_storage majors (was #39; flutter_secure_storage stops at 10 so Android data migrates before 11 removes the old ciphers), Express 5 and dotenv majors (was #40; Express 5 rejects the `app.get('*')` Web fallback route), and the moderate advisories `npm audit fix` resolves (the remaining `glob`/`minimatch` one comes through firebase-admin → google-gax → rimraf 5 and waits for upstream) | done (released 2026-11-16) |
| 0.2.0 | File browser drive switcher (done: `drives` on every backend OS and the first-breadcrumb menu; the swarm work-tree picker has none). Today the browser starts on the C: drive (`%USERPROFILE%\Relay`), `C:\` has no parent and the app has no drive list or path entry, so another drive is reachable only through `RELAY_DEFAULT_DIR`, a chat link or a recent workspace, although the backend already lists any absolute path. Done when: on a Windows backend the directory listing reports the existing drive roots (open file access only; an isolated install reports none), the first breadcrumb or Up from a drive root offers them, choosing `D:\` lists it and can make it the work directory, a backend without the field still browses as before, and server plus Flutter tests cover the listing, the switcher and the isolated case. Also app and backend self-update (see Features), done when an Android and a Windows client and a Linux, macOS and Windows backend on 0.2.0 each update themselves to the next release. Also the Tutorial rebuilt as a searchable library of Markdown articles (see Features), done when every user-facing feature in the Features table has an article in both languages and `check_docs.js` and `tutorial_test.dart` pass | done (released 2026-11-18), except self-update: it runs once 0.2.1 is released to update to |
| 0.2.1 | `node scripts/release/check_versions.js` prints "Release versions match: 0.2.1"; a `release.yml` run with `apple_only` uploads an iOS build that reaches Ready to Test in TestFlight and a macOS zip whose app passes `spctl --assess` after download; the release draft carries the unsigned IPA and starts with an English and Chinese iOS note (TestFlight link from the author, IPA unsigned); an Android and a Windows client and a Linux, macOS and Windows backend on 0.2.0 each update themselves to 0.2.1 | Apple signing verified on 2026-11-19 (run 35: build 0.2.1 (35) uploaded to TestFlight; macOS app notarized, stapled, `spctl` "Notarized Developer ID"); the first notarization (run 34) outlasted the 1-hour wait; downloaded-app check and self-update pending |

## Changes

Architecture-level changes only. Keep the latest 10; fold older entries into
one summary line.

- Earlier: server routes split into server/routes (2026-06-10); agent controls persisted per workdir + agent + session (2026-10-02); feature dependencies made acyclic, with the drawer, quota state and code_block.dart moved so features never import each other (2026-10-17); context-windows.js added because no CLI exposes a model's context window before a reply (2026-10-17); upload/zip, background turns and the scheduled-message runner moved from server.js into lib/ (2026-10-18); session-slots, sse and bounded-integer extracted from the session pools and streams so their policies could not drift (2026-10-18); ACP pool gained an optional authenticate step so Cursor joins the existing session pool (2026-10-25); Cursor runs one ACP process per model choice under Relay's own CURSOR_CONFIG_DIR, because it applies a model to its whole process and persists every choice as the host CLI's default (2026-10-25); server/lib/cli-paths.js added so agents.js, model-discovery.js and filesystem.js share one CLI lookup (2026-10-26); chat screens split by responsibility and routes given routeContext for state and I/O (2026-10-26); repository regrouped by role into app/{core,shell}, scripts/{install,release,dev} and docs/ (2026-10-29); design constraints moved from AGENTS.md into Invariants here (2026-10-29); Antigravity joined the shared ACP pool, with context and quota read from its language server because ACP reports neither (2026-11-06); `mcp/` added as a client of the HTTP API so personal agents need no new backend surface (2026-11-09).
- 2026-11-15: added server/lib/browser-manager.js and features/browser; terminal-manager's upgrade listener hands paths it does not own to the browser manager. Reason: viewing a dev page on the backend's localhost from outside its network needs a host-side browser over Relay's existing authenticated connection, without port forwarding (path rewriting, HMR sockets, same-origin access to the Relay Web client) or new dependencies.
- 2026-11-15: added server/lib/peer-client.js; routes/group runs remote Swarm members on another Relay backend through its existing HTTP API, with the peer credential supplied by the app per request. Reason: a Swarm needs agents from several machines without changing the other backend, adding a pairing flow, or storing another machine's token.
- 2026-11-15: the release workflow builds and signs the Android APK from GitHub Actions Secrets; `scripts/release/add_signed_android.sh` remains a local fallback. Reason: every release asset, including the APK, now comes from one verified workflow run on the release commit; the workflow still checks the release certificate before uploading.
- 2026-11-15: Linux and macOS backend scripts merged into scripts/install/unix; lib/linux.sh and lib/macos.sh adapt only system software and services, and scripts/install/{linux,macos} forward to it. Reason: two copies had drifted until macOS lacked the menu, agent CLI install, Web choice, token management and one-line install that Linux had.
- 2026-11-17: removed the Windows GUI setup (Setup.cs, setup-action.ps1, scripts/release/build_windows_setup.ps1, the bundle's Setup.exe and `setupGui`); scripts/install/windows/setup.ps1 mirrors scripts/install/unix/setup.sh. Reason: one command-line setup on every OS, so Windows does not carry a second UI to keep in step with the Unix menu.
- 2026-11-16: added server/lib/self-update.js and scripts/install/windows/update.ps1; the app downloads and installs its own releases (open_filex hands the file to the system). Reason: updating meant a manual download on every device and a host login for every backend; the backend route reuses the host's existing upgrade path instead of a second updater.
- 2026-12-19: the quota watch no longer polls every five minutes; Claude and Codex each run a keepalive loop that reads usage shortly before and just after its reset and passes the readings to the reset watch, and Codex gained its own keepalive (`ENABLE_CODEX_KEEPALIVE`). Reason: every Codex usage read is a billed Responses request, so the five-minute poll spent quota and CPU all day; one read on each side of a reset gives the watch the same drop.
- 2026-12-20: Codex usage is read from the free `/backend-api/wham/usage` (as the Codex CLI does) and its keepalive sends a Responses turn read to completion. Reason: Codex keeps only a window with recorded usage, and the old probe dropped the stream after its headers, so the window never started and every read showed a fresh five hours.
- 2026-11-21: the backend install flow was reviewed across Linux, macOS and Windows. server/scripts/windows-setup.js became setup-status.js, which the Unix agent menu also reads; Windows runs the backend under server/scripts/keep-running.js; Unix update.sh stages, health-checks and rolls back like update.ps1 and restarts through the new release's adapter; Linux registers PM2's boot unit. Reason: Linux did not survive a reboot, a Windows crash stayed down, a failed Unix update could leave a remote host dead, and the two setups had drifted (agent list, port, Quick Tunnel URL handling).
- 2026-12-25: Claude's questions and plans reach the user through the turn's existing stream and history (`onAsk` in agent-turn.js), setting changes and added messages go to the running Claude process as control requests, and Claude's catalog comes from the CLI's handshake instead of a binary scan. Reason: in a chat nobody could answer, so Claude guessed; a restart per setting change cost seconds and killed background tasks; and a scan cannot know efforts, Auto or Fast. No polling, store or long-running process was added.

## Review

Last review: 2026-10-29
Features since last review: 10
Last result: Intent OK, Structure OK, Entropy OK, Test value Problem, Documentation OK, Operability OK, Evolution OK, Performance OK; 3 open findings (no test checks that Cursor's process starts with Relay's CURSOR_CONFIG_DIR; history.js background writes never recover after one failed write; json-store overwrites a file it cannot load).

## Deviations

- [open] 2026-10-17: history.js keeps its own JSON writer instead of json-store. Reason: history needs debounced async writes.
- [closed] 2026-10-17: features/* import features/chat/bot_chat_controller (reverse edges). Reason: none given; BotChatController predates the split. Closed 2026-10-17: no feature outside chat imports it.
