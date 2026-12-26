# Relay handbook

This is the durable operating and architecture reference for Relay. Start with
the [README](../README.md), use the [backend setup guide](install.md)
for installation, and read [SECURITY.md](SECURITY.md) before exposing a
backend outside a trusted network.

## Production deployment

Relay carries a bearer token on every API request and can start coding agents as
the backend OS user. A stable deployment should have all of the following:

- Terminate TLS at a named Cloudflare Tunnel or a reverse proxy such as Caddy or
  Nginx. A routable `http://` `PUBLIC_BASE_URL` triggers a warning but is not
  blocked.
- Keep `HOST=127.0.0.1` when the tunnel or reverse proxy is on the same host.
  Direct mode uses `0.0.0.0`; expose it only behind HTTPS and a firewall.
- Set `PUBLIC_BASE_URL` to the exact URL imported by clients. Regenerate and
  re-import credentials after it changes.
- Run Relay as a non-root user and restrict that user's filesystem access.
- Set `RELAY_FS_ROOTS` to the absolute directories the file API should reach.
  Without it, the API is filesystem-wide except for its built-in denylist.
- Generate one credential per device. Revoke and delete old device tokens rather
  than sharing one token.
- Keep `.env`, tokens, credential exports, CLI login state, push keys, history,
  sessions, settings, `server/context-windows.json`, `server/reported-models.json`,
  `server/cursor-config/`, groups, quota state, and FCM
  service-account files out of git and release archives.

### Reverse proxy requirements

- Forward normal HTTP requests and long-lived SSE responses. Disable buffering
  for `/api/events`, `/api/chat`, and `/api/group/chat`.
- Forward `Upgrade`/`Connection` headers for the WebSocket endpoints
  `/api/terminal/connect` and `/api/browser/connect`. Do not log their one-time
  `ticket` query value.
- Keep proxy timeouts above `AGENT_TIMEOUT_MS` (60 minutes by default).
- Pass the real client address in `X-Forwarded-For`. Relay trusts forwarded
  addresses only from loopback proxies.
- Match proxy body/response limits to Relay's defaults: 100 MB per upload and
  300 MB per download. Override with `UPLOAD_MAX_BYTES` and
  `DOWNLOAD_MAX_BYTES` only when the full path can handle larger transfers.
- Narrow browser access with `CORS_ALLOW_ORIGIN` when the Web app has a stable
  origin.

Relay applies a general limit of 600 ordinary API requests per minute per IP.
Long-lived chat/SSE and file-transfer endpoints are excluded from that counter
but still require authentication. Failed bearer-token attempts have a separate
15-per-minute per-IP limit.

### File API boundary

The built-in denylist currently covers Relay's token file, `.env`, generated
credential directory, Web Push/FCM token stores, the FCM service-account key,
`~/.ssh`, Claude Code OAuth
credentials, Codex auth, Cursor's `auth.json`, and Relay's own Cursor config
directory `server/cursor-config/`. It also covers siblings whose names start with a
sensitive basename followed by a dot, such as `.env.bak-x`, `tokens.json.bak`,
and `auth.json.old`, including atomic `.tmp` files. It is not a general secret
scanner and does not cover every third-party CLI configuration. Use
`RELAY_FS_ROOTS` and a restricted backend user for the actual production boundary.

Directory downloads are zipped and rejected if the tree would contain a denied
path. Native uploads/downloads stream; Web downloads use a browser Blob and may
hold the file in memory up to the configured cap. Unix directory downloads call
the host's `zip` command; Windows uses PowerShell `Compress-Archive`.

Tapping a file opens a read-only preview: supported images (JPG, PNG, WebP, GIF,
BMP, and ICO up to 20 MiB and 40 million pixels) render in a zoomable viewer;
Markdown files (`.md`, `.markdown`) render by default without loading embedded
images, with a toolbar toggle to inspect raw source (files over 20,000
characters open as source); and other UTF-8 text files show their first 512 KiB
with a notice when truncated. Other binary content (containing NUL bytes,
invalid UTF-8, or malformed/oversized image files) cannot be previewed. Supported
code languages are syntax-highlighted up to 20,000 characters; larger or
unrecognized content stays plain text. Preview uses the download endpoint, so
its path policy and download size limit still apply; the download button saves
the full file.

`POST /api/fs/upload?path=...&name=...` accepts `mkdir=1` to create a missing
workdir-relative upload directory and its parents. Before creation, Relay checks
workdir confinement (including existing symlink ancestors), the denylist, and
`RELAY_FS_ROOTS`. Absolute paths and requests without `mkdir=1` still require an
existing directory. Solo-chat attachments use this option for
`<workdir>/.relay/uploads/`; these files appear in the repository's git status
unless `.relay/` is ignored.

## Wallpaper

Settings → Wallpaper edits one image shared by every solo chat, Swarm and the
chat home, independent of backend, workspace and session. The device stores one
JSON preference record with the image reference, separate light/dark
opacities, and the acrylic blur and tint shared by both themes. Defaults are no
image, 80%/20% opacity, blur 6 and tint 55%. The single slider follows the
current app theme and updates the preview during dragging; the blur (0-30) and
tint (0-100%) fields below it update the preview on every valid number and show
the range as an error otherwise. The preview stays on screen while the controls
below it scroll, so it remains visible with the keyboard open. Selecting,
removing or adjusting an image changes a draft; **Save** applies and persists it
in one replacement. Leaving the editor without saving keeps the prior settings.

Imports accept JPG, PNG and WebP. On Android, iOS and desktop, **Save** copies
the original file unchanged into the app support directory (`wallpaper/`), the
preference keeps only its file name, with no size limit; replacing or removing
it deletes the previous copy. Chat decodes only the pixels the display can show
(the short side at the display's long side), so a large photo stays sharp
without costing frame time. The Web keeps
the image inline in localStorage, so it accepts up to 20 MiB and 40 million
pixels and makes a JPEG copy with a long edge of at most 1920 pixels, reduced
further to fit 256 KiB, using asynchronous browser bitmap decoding and canvas
encoding so the loading indicator keeps animating; transparent pixels are
flattened onto neutral gray, and clearing site data removes it. Images stay on
the device.

Chat draws a centered, aspect-preserving cover image behind its surfaces. The
first-level pages (solo chat, the chat home and Swarm) make everything drawn on
the wallpaper acrylic: headers, sidebars, drawers, banners, home cards,
composers and message bubbles share one 72% theme tint over clipped backdrop
blur, and the composer surface reaches the bottom edge behind the gesture bar.
Those surfaces never overlap, so a page blurs one shared backdrop snapshot
(`BackdropGroup`) instead of one per surface; the drawer, which covers the chat,
and a surface nested in another take their own. Every other page opened from
the app (File System, Quota Usage, Settings, ...) shows the wallpaper image
itself blurred under the same tint and keeps solid content. An empty chat
shows only the wallpaper. Removing the image restores solid surfaces after Save.

## Credentials and agent login

`npm run credential` creates an encrypted `relay.credentials.v1` QR/JSON
envelope containing the backend URL, machine identity, and one revocable device
token. It uses PBKDF2-HMAC-SHA256 (600,000 iterations) and AES-256-GCM. The
passphrase is prompted for interactively and is not saved. Unattended setups can
supply it with `--passphrase` or `RELAY_CREDENTIAL_PASSPHRASE`, at the cost of
exposing it to shell history, the process environment, or a launcher/config file.

Useful commands from `server/`:

```bash
npm run credential
npm run credential -- --url https://relay.example.com
npm run credential -- --list-tokens
npm run credential -- --revoke <token-id>
```

The app can scan a QR on supported mobile platforms or import it by image/file
and pasted JSON. Native clients use platform secure storage. The Web client is
subject to browser-origin storage security, so use a private profile on a
trusted device.

Generate a different credential for each device. **Machine details** (tap the
machine in the drawer or on the home page; **Machine credentials** are at the
top of Settings)
lists their token ids, device metadata, and last-use time. Revoke a token before
deleting its record; revocation also closes the terminal owned by that token.
Generating another credential removes old export files but does not revoke
tokens that were already issued.

Relay reports separate installed, authenticated, and usable state for every
known agent. Claude Code, Codex, and Cursor are signed in on the host with
each CLI's own login (`agent login` for Cursor). OpenCode and Hermes are
experimental. Every credential is created on the backend host. Relay never
logs a CLI in remotely.

Relay reports no login deadline because every supported CLI refreshes its
tokens. Short-lived access-token expiry is not a login deadline. Machine
details shows ready state for authenticated agents. Cursor's CLI binary is
`agent`, not `cursor`.

When the current ChatGPT login has several spaces, use the picker above the
Codex composer. Relay shows stable numbered labels and keeps the association
in private `server/codex-workspaces.json`. Preserve that file with chat state
during migrations. All devices switch together. Finish Codex tasks first.
To run a Swarm containing a local Codex member, return to its original space.
The model page shows the speeds available under current workspace policy.

Stored Codex state distinguishes managed ChatGPT, API-key, external-token, and
host-managed provider modes. An explicit **Recheck** calls `account/read` with
`refreshToken: true` on Relay's shared Codex app-server; a missing account or a
rejected refresh marks Codex as requiring authentication, while a transient
probe failure is reported as a check error and leaves the app's displayed state
in place.
Only normalized auth/status fields leave the backend: account identity and
credential values are discarded. Separately, `server/lib/usage.js` reads
Claude Code and Cursor tokens for quota reporting and can refresh an expired
Claude Code access token. Codex handles its own credential refresh through
the shared app-server.

## SSH terminal

**Machine details → Enter SSH** opens an interactive PTY on the backend. It
uses the backend service account's login shell, starts in that account's home
directory, and is presented by the same Flutter terminal emulator on mobile,
Web, and desktop. The colors follow Relay's current Light/Dark theme. Terminal
text uses the bundled `RelayTerminalMono` family, backed by Cascadia Mono, with
system monospace fallbacks for missing glyphs. Keep the bundled family as the
primary font: xterm measures its character grid before painting, and Chromium
can otherwise measure a proportional fallback and produce excessively wide
horizontal cells.

On Android and iOS a key bar below the terminal adds the keys a phone keyboard
lacks: Ctrl, Shift, Esc, Tab, and the four arrows. Ctrl and Shift latch: a lit
modifier applies to the next key, typed on the soft keyboard or tapped on the
bar, and then releases, so Ctrl then `c` sends `^C`; tapping it again cancels.
Esc, Tab, and the arrows send at once. Combinations such as Shift+Tab or
Ctrl+Left are encoded by xterm's keytab, exactly as from a hardware keyboard.

An authenticated `POST /api/terminal/ticket` returns a random, single-use ticket
valid for 30 seconds. The client redeems it at `/api/terminal/connect`; the
long-lived bearer credential is not sent in the WebSocket URL. One token record
maps to one PTY. Returning to Machine details leaves that PTY alive, and the
next Enter SSH reconnects to it; opening it elsewhere replaces the old socket
instead of creating another shell.
Revoking the device token closes the socket and PTY. Revocations made by the
credential CLI are picked up by the terminal heartbeat without a server restart.

Detached PTYs expire after 12 hours and retain up to 2 MB of output in process
memory for replay; terminal transcripts are not written to disk.
Operators can tune these bounds with `TERMINAL_IDLE_TIMEOUT_MS` (60 seconds to 7
days) and `TERMINAL_BUFFER_MAX_BYTES` (64 KB to 16 MB), or select a shell with
`RELAY_TERMINAL_SHELL`. These settings do not make the terminal a sandbox: it
has the full permissions of the backend OS user and bypasses the file API's
denylist and `RELAY_FS_ROOTS`.

## Browser

**Drawer → Browser** shows a page served on the backend machine's own
`localhost`, such as a dashboard you are developing, from any client, including
one outside the backend's LAN or Tailscale network. The page is rendered by a
headless Chrome, Chromium, or Edge on the backend host and streamed to the app
as JPEG frames over Relay's existing connection; taps, drags, sliders, the
mouse wheel, and typing are sent back as browser input. Nothing is port
forwarded, so the page's own absolute paths, API calls, and hot reload work
exactly as on the host.

The address bar takes `3000`, `3000/admin`, `localhost:5173`, `127.0.0.1:8080`,
or a full `http(s)://` URL, and only loopback hosts (`localhost`,
`*.localhost`, `127.0.0.0/8`, `[::1]`). Links and redirects inside the page are
not restricted, so third-party sign-in or CDN assets still load.

The page is laid out for the device showing it: its width and height are the
picture's size in the app. Android and iOS, including mobile Web browsers, get
the page's mobile layout and touch events; desktop clients and desktop Web get
desktop layout and mouse events. Chrome's swipe-back gesture is turned off so
a horizontal drag never leaves the page; use the back button. A JavaScript
`alert`, `confirm`, or `prompt` is accepted at once and its text shown in the
app, because an unanswered dialog would freeze the page. On a phone, the
keyboard button opens a text bar: text typed there (with any IME) is inserted
into the focused field on the page, and its buttons send Backspace and Enter.

The backend looks for Chrome, Chromium, or Edge in their standard install
locations (on Linux, also on `PATH` and `/snap/bin/chromium`); set
`RELAY_BROWSER` to an executable path to choose one. Setup runs the same
check (`server/scripts/check-browser.js`) in step 1 and, when none is found,
shows how to install one and continues. Each device token owns
one browser with one tab. Leaving the page keeps it for 10 minutes, so
returning shows the same page; opening it on another device replaces the first
viewer. Each browser uses a new temporary profile that is deleted when it
closes, so sign-ins inside the page do not persist. There is no sound, no file
upload or download, and no clipboard; loopback links opened in a new tab navigate the streamed tab on the backend.
Other HTTP(S) links opened in a new tab are offered to the device’s browser after confirmation.

An authenticated `POST /api/browser/ticket` returns a single-use ticket valid
for 30 seconds, redeemed at `/api/browser/connect`, as for the terminal.

## Relay MCP

`mcp/` is a stdio [MCP](https://modelcontextprotocol.io) server that lets a
personal agent (an MCP client such as a chat bot) use a Relay backend the way
the app does. It has no npm dependencies and needs Node.js 22 or later on the
machine that runs the MCP client, which does not have to be the backend host.

It signs in exactly like the app: give it a credential JSON from
`npm run credential` and that credential's password. It decrypts them in its own
process, then talks only to the backend's HTTP API with the token inside.

1. On the backend host, from `server/`, create a credential for the bot so it
   can be revoked on its own:
   `npm run credential -- --label grokbot`.
   The credential's URL must be a fixed address: a named Cloudflare Tunnel or
   other domain, or a LAN/Tailscale address the bot can reach. **Relay MCP
   refuses a Cloudflare Quick Tunnel (`*.trycloudflare.com`) URL**, because it
   changes on every cloudflared restart.
2. On the bot's machine, get the code:
   `git clone --depth 1 https://github.com/elin66alpha/Relay.git`.
3. Add a stdio MCP server to the bot:

   | Field | Value |
   |---|---|
   | command | `node` |
   | args | `["<clone>/mcp/index.js"]` |
   | env `RELAY_CREDENTIAL` | the credential JSON text, or a path to the `.relay.json` file |
   | env `RELAY_CREDENTIAL_PASSPHRASE` | the credential password |
   | env `RELAY_WORKDIR` (optional) | starting workdir on the backend host; default is the backend's |
   | env `RELAY_MCP_NAME` (optional) | name shown with the token in Machine details (`Relay MCP (<name>)`) |

   Keep the password in the bot's secret store, not in chat or a file next to
   the credential.

Tools (each returns JSON text; long text is paged with `offset`/`maxChars`):

| Tool | Does |
|---|---|
| `relay_status` | backend status, this connection's workdir, agents with installed/authed/usable |
| `relay_agent_options`, `relay_agent_settings`, `relay_agent_update` | model, effort, permission, fast and Ultracode choices; get/set them per session; update a CLI |
| `relay_chat`, `relay_task`, `relay_steer`, `relay_cancel` | send to an agent; poll a turn's status, progress lines, reply and remaining background tasks; add a message to a running turn; stop a turn or one background task |
| `relay_history` | newest messages, one message paged, search, Markdown export |
| `relay_sessions` | list, create, activate, rename, delete, clear |
| `relay_workdir` | get, set (optionally create), recent |
| `relay_files` | browse, mkdir, read text (binary files report size only), write text |
| `relay_swarms`, `relay_swarm_chat` | list, create, members, delete, clear, history; send a round (members on other machines cannot run from MCP) |
| `relay_usage`, `relay_quota_schedules` | quota report; list, create, cancel scheduled messages |
| `relay_machine` | hardware/disks/temperatures or the diagnostics report |
| `relay_terminal` | type into this credential's own PTY and read the output |

Not available: wallpaper, push registration, switching machines (add one MCP
server per backend), token management, always-on sessions, the localhost
Browser, updating the backend, and the app's local settings screens.

Behaviour to know:

- `relay_chat` waits up to `waitSeconds` (default 20) and then returns
  `status: "running"` with a `requestId`. The backend keeps running the turn;
  call `relay_task` with the returned `requestId`, `agent`, `sessionId` and
  `workdir` until it is `done`, `cancelled` or `error`.
- Claude Code can go on working in the background after its reply.
  `backgroundTasks` then lists what still runs, and what Claude says when it
  ends is a new message in `relay_history`, not part of that `requestId`.
- Claude's questions and plans never wait for a bot: Claude ends its turn with
  the question or plan as the reply, and the next `relay_chat` answers it. To
  approve a plan, first set a permission other than Plan only.
- A tool called without `sessionId` uses the agent's active session. A new
  Claude Code session starts on Bypass (Auto-accept edits on an isolated
  install), so set `permission` first when the bot should do less.
- The workdir belongs to the MCP process, so switching it moves no other device.
  Conversations are shared: the app shows the bot's messages in the same
  workdir, agent and session, sending a message makes that session active there,
  and a finished turn sends a notification when no device is viewing that
  workdir.
- The credential and password grant what the app grants: every agent, files
  outside the denylist, and a shell. Revoke the bot's token in **Machine
  details** to cut it off. Pointing a bot that is itself a coding agent at the
  workdir it is working in lets two agents edit the same files.

## Runtime model

### Agent sessions

No agent is re-spawned per turn. Each keeps a live CLI session that turns are fed
into, the way a terminal session works, so follow-up turns skip the cold start
and cancelling a turn interrupts it instead of ending the conversation. Claude
Code runs one Agent SDK process per conversation; OpenCode, Hermes, and Codex
speak stdio JSON-RPC (`acp` for the first two, `app-server` for Codex), where one
process per agent hosts every chat because each session carries its own workdir.

Every pool is only a cache. The resumable session id in
`server/agent-sessions.json` stays authoritative, so a chat whose process was
closed reloads into the same conversation on its next turn — the same behaviour
as before, just slower for that one turn.

Idle sessions are closed and there is a cap on how many stay live, because these
processes can be resource-intensive. See `RELAY_CLAUDE_*` and `RELAY_AGENT_*`
in `server/.env.example`. Defaults retain up to three Claude processes and four
live JSON-RPC sessions per agent, with a 15-minute idle timeout. Turns past a
cap wait for a slot. Up to three solo-chat sessions per backend can be marked
**always-on** (in backend memory only, cleared on restart): they are never
idle-closed or evicted by LRU and sit outside the per-pool caps so ordinary
sessions keep their full quota.

Work an agent starts in the background now outlives the turn that started it,
except on Codex: its sandbox kills each command's process group as the command
returns, so background work there survives only if it detaches into its own
session (`setsid`). A Claude process with background tasks still running
(background subagents, Monitor, background shells) is not closed as idle, and
is evicted for the cap only when no other idle process can make room.

When such work wakes Claude while the chat is idle, the turn it starts is
shown in solo chat as a reply of its own once Claude writes text, queued behind
any waiting turn and stopped by Stop like any other. A turn that only runs tools
stays invisible. Codex child-agent completion replies use the same solo-chat
flow. Relay enables `multi_agent_v2` and the experimental
`wake_on_agent_messages` feature only for its own Codex app-server process,
without changing the host's Codex configuration; this was verified with Codex
0.169.0. Child-agent activity keeps its parent session from idle closure, up to
the normal turn timeout since the last activity if no completion arrives; the
session cap can still evict it. Ordinary background shell exits do not wake
Codex. Stop also prevents native Codex mail from automatically waking that
interrupted thread until another user turn.

Claude Code can wait for a person in two cases: it asks a question
(`AskUserQuestion`) or it has finished a plan on the Plan only tier. Both show
as a card in the running reply on every device with that chat open. A choice or
a typed message answers it and the same turn goes on; approving a plan picks
the permission tier it runs on, which is saved for the session. When no device
has the workspace open, the task notification says that an answer is needed.
Only turns sent by a client that can show the card wait, for at most 30
minutes; after that, and in Swarms, scheduled messages, background replies and
Relay MCP, Claude is told that nobody is there and decides or ends its turn. The
question lives in backend memory with its turn, so a backend restart ends both.

A message queued behind a running Claude turn has **Send now**: Claude reads it
after its current tool call, and the reply quotes it there. If the turn was
already ending, it runs as a turn of its own. While Claude has background tasks,
their count shows beside the context meter and opens a list with Stop per task.
Typing `/` in the composer lists the slash commands Claude Code offers in that
workspace; the list is read once and kept for ten minutes.

In a Codex solo chat, **Send now** sends the queued follow-up to the running
turn using `turn/steer` and its exact turn ID. Relay quotes the accepted text in
the streamed reply and history. If the turn is over or delivery is uncertain,
the draft returns to the composer for review. It never starts a new turn
automatically after a steering attempt.

Antigravity background replies woken by timers, subagents, or background
commands use the same solo-chat flow and can be stopped with Stop. Relay
watches the isolated worker's language-server trajectory while the chat is idle,
answers waiting interactions according to the session's permission tier, and
filters out background steps replayed by the next user turn. Swarm members,
Cursor, OpenCode, and Hermes do not surface automatic turns.

Deleting or clearing a conversation removes Relay's history and stored resume
id, then asks the pooled integration to remove its CLI-side transcript. That
last step is best effort because the external CLI can reject or fail deletion;
inspect the host's CLI state if guaranteed erasure is required. Cursor has no
delete command, so Relay removes that session's directory under
`server/cursor-config/acp-sessions/` itself.

### Workdirs, conversations, and settings

Open File System from the drawer, the current workspace on Home, or the solo-chat
title. Selecting a different recent workspace on Home switches the active
project; selecting the current one opens the file browser. Home disables
directory actions during refresh, clears recent directories on a machine
switch, and ignores responses and directory actions belonging to the old machine.

Home shows up to five recent workspaces. The top of the file browser shows up
to five as compact tags in a single horizontally scrolling row. Selecting a
tag switches the active workdir and displays that directory in the browser.

The file browser keeps its breadcrumb bar above the scrolling list. Select an
ancestor segment to jump to it, or use the up arrow, `..` row, or a right swipe
on the list to visit the parent. Windows UNC paths retain the server and share
as a single root. When the backend has more than one disk, the first segment
shows a ▾ and opens a menu of them: the drive letters on Windows, `/` plus each
mounted disk on macOS and Linux (the disks the machine page lists). An isolated
install offers none. Navigating through folders or breadcrumbs does not change the
active workdir: use **Set as work path** to select a new project, or the
work-path chip to return to the current one.
The current workdir is also marked when it appears in a directory listing.
Refresh and hidden-file controls are in the app bar. If the initial workdir
request fails, Refresh retries it without leaving the page. The Swarm work-tree
picker also has a `..` row; selecting its work tree does not change the device's
active workspace.

Each device stores its current workdir per backend and sends it in `X-Workdir`. Backend state
then uses two related scopes:

| State | Scope |
|---|---|
| Named conversation, history, running turn, native CLI resume id | `workdir + agent + sessionId` |
| Model, effort, permission, fast mode, Ultracode | `workdir + agent + sessionId` |
| Swarm list | workspace in `X-Workdir` |
| Swarm transcript and member sessions | Swarm id plus its chosen work tree |

An agent context supports up to eight named conversations. `Main` preserves the
legacy scope key and cannot be deleted or renamed. Renaming another session only
changes its label, even during a running turn; its position and the active session
stay the same. Turns in one exact conversation scope
queue; other sessions can continue independently. Devices on the same scope
share backend history and live events. A new session starts from a copy of the
settings of the session it was created from; a session with no settings of its
own (one created before settings were per session) follows Main's until its
first change.

In solo chat, **+ → Attach file** picks one or more files, including during a
running turn. Each file uploads to `<workdir>/.relay/uploads/` with a
`yyyyMMdd-HHmmss-` prefix from the device's local time. Each successful upload
appends its workdir-relative path on a new line in the draft; the user sends the
message when ready. Attachments appear in that repository's git status unless
`.relay/` is ignored.

Above the solo-chat composer, the context usage line shows `<used> / <window>`
in tokens (for example, `42k / 200k`), using the latest reported usage in the
conversation. A new or cleared conversation shows `0 / <window>`; a conversation
with replies but no recorded usage shows `? / <window>`. An unknown window is
shown as `?` until that agent and model has reported one. The backend remembers
the last reported window per agent and model in the generated state file
`server/context-windows.json`, so an empty conversation can show the known limit.
Cursor reports no context usage, so the line is hidden while Cursor is active.

Antigravity requires a recent `agy` supporting `agy acp --process-per-session`.
Install it and run `agy acp --login` on the backend host, then restart Relay and
recheck agent status. Relay uses the shared ACP pool with isolated session workers;
turns stream, reuse the live session, and resume the saved conversation after eviction.
Models come from `agy models`, refreshed at startup and on picker opens every ten
minutes. Multiple effort variants appear as one model with a separate effort
control, ordered low to high. Saved variant selections retain their model and effort. Cautious mode refuses approval
requests; auto-approve accepts them. Deleting a Relay chat closes its live session
and forgets its ID; agy transcripts remain managed by the host CLI. Antigravity
quota appears in Usage, with each Gemini, Claude/GPT and Argon bucket kept
separate, while the composer strip shows a short hint pointing to Quota usage.
A running Antigravity conversation answers
instantly; otherwise Relay runs `agy -p /usage` (about two seconds, no model
turn). Results are cached for five minutes. Quota schedules remain Claude/Codex only.

Agent controls are capability-aware:

| Agent | Model | Effort | Permission | Fast | Authentication |
|---|---:|---:|---:|---:|---|
| Claude Code | yes | yes | yes | yes | OAuth |
| Codex | yes | model-specific | yes | yes | active app-server mode: managed ChatGPT, API key, external token, or host-managed provider |
| Cursor | yes | model-specific | yes | yes, models with a fast option | host auth file or `CURSOR_API_KEY` |
| OpenCode | yes | yes | yes | no | host-managed, optional key |
| Antigravity | yes | model-specific | cautious / auto-approve | no | host `agy acp --login` |
| Hermes | shows the host's configured model; pins | no | yes | no | host-managed key |

Fast mode defaults off, may use more quota or cost more, and is visible only in
the solo-chat composer. Relay sends an explicit Claude `fastMode` setting,
Codex `serviceTier`, or Cursor `fast` option on every turn. Claude Code reports
whether the account and model have it; when not, the switch is off and says why.
Availability still depends on
the selected model, CLI version, account, and provider. Swarm storage can retain
the field, but the current Swarm form exposes only model, effort, and permission.

Ultracode is a Claude Code switch on the Effort page, off by default. It is a
Claude Code setting, not an effort level: with it on, Claude plans multi-agent
workflows for substantive tasks at the chosen level, which uses quota much
faster. Relay sends the `ultracode` setting on every start. When it is on, Relay
also sends `enableWorkflows`, because workflows are off by default on Pro, and
under Auto-accept edits it approves the `Workflow` tool, which that tier
otherwise refuses in SDK sessions. Plan approves nothing. It needs Claude Code
2.1.284 or later and a model with `xhigh`; the CLI ignores it on other models.
Swarm members always run with it off, because a workflow answers in a background
turn, which a Swarm does not receive.

Claude Code starts on **Bypass** with Medium effort (Auto-accept edits on an
isolated install). Its **Auto** tier lets Claude check each action and refuse
risky ones; an isolated install does not offer it, and a model without it uses
Auto-accept edits. What a tier refuses shows as `Blocked` among the steps.
Settings already saved for a session do not change with the defaults.

Claude settings apply to the running process before the next turn, so
background tasks keep running. Changing to or from Bypass, or turning on
Ultracode under Auto-accept edits, restarts the process and resumes the same
conversation. OpenCode
and Hermes settings apply over ACP without restarting their shared process.
Cursor applies a model, effort and speed to a whole process, so each distinct
choice runs in a Cursor process of its own (conversations with the same choice
share one), and changing it resumes the conversation in the matching process.
These processes use Relay's own Cursor config directory, `server/cursor-config/`,
so model choices made in Relay never change the host user's `~/.cursor`
defaults; login is still the host's `agent login`. Codex
applies model, effort, and service tier per turn; changing its sandbox reopens
the thread while resuming the same conversation, without respawning the shared
app-server process.

Claude models, their effort levels, and Auto and Fast availability come from the
installed CLI at backend startup, after a CLI update, and when the picker opens
(at most every ten minutes); reading them sends no prompt.

Codex model and reasoning choices come from the installed CLI's structured
catalog and keep each model's advertised order/default. Updating Codex clears
the discovery cache. Cursor's catalog comes from its ACP server
(`cursor/list_available_models`) at backend startup, after a CLI update, and
when the picker opens (at most every ten minutes). Each model offers its own
effort levels and, where it has one, the fast switch; context size and thinking
stay at the model's default. Relay keeps the last list in the generated state
file `server/reported-models.json`; before the first answer, and when Cursor is
not signed in, the picker offers only Auto, which is also the default.
OpenCode's list comes from `opencode models` on the same schedule: its free
models, which change on OpenCode's side, plus every provider configured in the
host's OpenCode (`~/.config/opencode/opencode.json` or `opencode auth login`),
each labelled with its model name over its provider. Before the first answer it
offers `big-pickle`. Hermes' picker shows the one model configured on the host
(`hermes model`), read with `hermes config get model.default` on the same
schedule; it is a label, so Hermes keeps running its configured model. Both are
kept in `server/reported-models.json` too. Local pins may be added in the
gitignored `server/models-extra.json`.

The model page lists main models first and links to the rest from the bottom
of the screen. For Cursor that second page holds every model outside the Cursor
plan's included usage (anything but Auto, Grok and Composer), which bills
prepaid usage from the first request. For Claude Code and Codex it holds legacy
models: older versions of a family, and families with no model in the newest
generation. They stay selectable. The Swarm form offers only main models.

### History, search, and export

Relay keeps raw chat messages in `server/chat-history.json`, capped at the most
recent 200 messages in each conversation or Swarm scope. This file is backend
state, not an encrypted archive, and can contain prompts, agent output, and
sensitive project context. Protect it and any backups with the same care as the
backend account.

In solo chat, settled messages offer **Copy**; agent replies copy the final
answer text. Your own messages also offer **Edit**, which replaces the draft
with that message's text for you to revise and send. Editing leaves stored
history unchanged and sends nothing until you choose to send.

Links in finished solo-chat replies are tappable. A web address (`http`,
`https`, `mailto`) opens in the device's browser only after a dialog shows the
full address. A file path, absolute or relative to the current workdir and with
any `:42` or `#L42` line suffix dropped, opens the file preview, or the file
browser when it names a directory. Lookups go through the same file API, so its
path policy applies. Other schemes are ignored, plain-text paths that are not
Markdown links stay text, and Swarm chats do not open links.

The client can search the current workdir across named sessions and agents, or
limit the search to the current agent. The backend returns at most 50 matches;
the client can jump to and highlight a result. Markdown export covers the
current conversation. Search snippets and exported Markdown pass through
Relay's targeted token-pattern redaction, but that filter is not a general
secret scanner and does not alter the raw stored history.

### Swarms

A Swarm is one canonical transcript above several independent CLI sessions.
Each workspace bucket can store up to 20 Swarms, with up to eight members in
each, and `GET /api/groups` lists every Swarm on the backend regardless of the
device's current solo-chat directory. A human message that mentions no one goes
to the member who spoke last; before any member has spoken it is refused with
`GROUP_NO_MENTION`. When a human message mentions multiple
members, Relay runs them one after another in mention order: each member is
planned right before it runs, receiving only what is new since it last spoke
(including replies already given earlier in the same wave).

Members can summon each other. A member's prompt states its own machine and work
directory, lists every other member with its `@handle`, machine and work
directory, and notes that it cannot read or edit files on another machine. Any
member named in a reply speaks in the next wave — unless it already ran after
that reply in the same wave (and has therefore already seen it).
`RELAY_SWARM_MAX_HOPS` bounds how many agent-driven waves follow the human's
message (default 3; set 0 to keep summoning human-only), because two members
that keep naming each other would otherwise run — and bill — without end. A
member cannot summon itself, and a turn that failed or was cancelled summons no
one. Members still named after the last allowed wave are reported in the round's
`group_done` as `unsummoned`, and the app shows who they are.

Each Swarm runs one round at a time, while different Swarms can run
concurrently. While a Swarm's round runs, the composer offers Stop instead of
Send for that Swarm (including after leaving and reopening it or on another
device); a second message to the same Swarm is refused with `GROUP_BUSY`.
Replies are not streamed: each member shows as working, with its latest progress
lines (`group_agent_progress`), until its whole reply is in. A finished round
sends one task notification named after the Swarm instead of one per member, and
a backend hosting a remote member's hidden swarm session sends none for it.

At creation, a Swarm picks its local work tree (defaulting to the machine's
`defaultDir`, not the last-used solo directory) and per-member model, effort,
permission, nickname, and prompt/persona. Work directories are validated at
creation and can be changed later from the Swarm menu (**Change work
directory**), which validates the new path(s) and resets only the affected
members' sessions (refused with `GROUP_BUSY` while a round runs). Swarms can
also be cleared, updated, deleted, or saved as reusable JSON templates.
Templates contain the name, member list, and member configuration; they omit the
machine-specific workdir, id, and transcript.

The create and edit form groups agents by machine: this machine first, then
every other machine in Settings → Machine credentials, listing that machine's
usable agents (a machine the app cannot reach shows why). Tap an agent to add it
and tap a member to configure it. The name is optional (the lowest unused
`Swarm N` by default).

#### Members on other machines

A member can be an agent on another Relay backend. The Swarm, its transcript
and its rounds stay on the backend that hosts it (A); a turn for a remote
member is sent to the other backend (B) through B's ordinary API
(`GET /api/agents`, `GET`/`POST /api/sessions`, `POST /api/chat` over SSE,
`POST /api/chat/cancel`, and on removal `POST /api/sessions/delete` or
`POST /api/session/clear`), so B needs no change and may run an older version.

- A remote member key is `<peerId>:<agentKey>`, where `peerId` is the first 12
  hex digits of the SHA-256 of B's normalized `baseUrl`. The same agent can be
  a member on several machines; remote labels append the machine name
  (`Claude Code (Studio)`), and when two members share an agent label, the local
  member also appends this machine's hostname. Mentions accept readable
  `@<peer-slug>:<agentKey>` handles (such as `@studio:claude`) in addition to
  `@<peerId>:<agentKey>`, and nicknames keep working and take precedence.
- Adding a remote member checks that B is reachable and has the agent, then
  creates a dedicated hidden swarm session on B (`kind: 'swarm'`, named
  `Swarm: <swarm name>`) in the chosen work directory on B (defaulting to B's
  `defaultDir`). Hidden swarm sessions do not appear in B's session list, have
  their own cap (32 per context), never become B's active session, and are
  excluded from history search. Against older peers that do not advertise
  `swarm-sessions`, A uses a reference-counted guard to restore B's previous
  active session once all concurrent turns on that agent finish.
- B's own model, effort and permission for that session apply; the Swarm sets
  only nickname, prompt and the work directory on B. Changing a remote member's
  work directory later creates a new session in the new directory and deletes
  the old one (rolling back on failure).
- The app sends B's credential with each request that reaches B's members. A
  never stores it (see [Security](SECURITY.md#swarm-members-on-other-machines)).
  A member whose machine is not in this device's credentials is marked "This
  device is not connected to that machine", and if summoned its turn ends with
  `PEER_NOT_LINKED` while the other members run.
- An unreachable B, a refused credential or a timeout ends that member's turn
  with `PEER_UNREACHABLE` or `PEER_UNAUTHORIZED`. Adding a member fails without
  creating anything with those codes or `PEER_UNKNOWN_AGENT`.
- Stop cancels the remote turn on B with the same request id.
- Deleting the Swarm or removing the member deletes its session on B, and
  clearing the Swarm clears it, when the request carries B's credential; that
  never blocks the change on A.

B sees these turns as turns from the app's device. If no device has the work
directory open on B, B sends its own task notifications for them.

### Quota and notifications

The usage screen reports Claude Code, Codex, and Cursor. It queries each source on its
own (`GET /api/usage?source=claude|codex|cursor`; an unknown source is a 400), so one
card fills in as soon as its source answers. The solo-chat composer also pins
the active agent's remaining quota above the input for Claude Code, Codex, and Cursor; it
reads the same per-source endpoint when the agent changes and after each turn,
at most once a minute per agent, matching the backend's one-minute usage cache.
Claude Code reports both windows with every turn, and the backend keeps that
reading instead of asking again.
Cursor reads the host auth file (or exchanges `CURSOR_API_KEY`) and asks Cursor's
dashboard for included usage. An X plan such as Premium is one weekly pool; an
older Cursor plan is two pools, Cursor models and API models. The query does not
spend usage. Cursor's reset does not queue a scheduled message.
Reset detection and
scheduled messages support Claude Code and Codex only, configured from the
schedule button on their cards in **Quota usage**. A schedule stores one
prompt per source and workspace for the next detected five-hour reset.

Claude's five-hour window only exists while it runs: once it lapses the usage API
reports no reset time, which the app can only show as unknown. The backend keeps
the window cycling by sending one minimal Claude Code request (one output token)
whenever the window is idle, then sleeping until just after the new reset
moment. It is enabled by default, is billed like an ordinary provider request,
and can consume quota. Set `ENABLE_CLAUDE_KEEPALIVE=false` to turn it off and
accept the unknown state; `CLAUDE_KEEPALIVE_MODEL` overrides the model used for
the ping.

Relay reads Codex quota through the shared app-server's
`account/rateLimits/read` and uses the limits for the active ChatGPT workspace.
The usage card includes model-specific windows when available. Switching
spaces clears the in-memory reading and the five-hour reset baseline. A CLI
missing this RPC falls back to the read-only `/backend-api/wham/usage` endpoint.
That fallback and the Codex keepalive require a file login under `CODEX_HOME`
(default `~/.codex`). An idle account reports a fresh five hours on every read,
which Relay treats as unknown. The Codex keepalive then sends one minimal
Responses request and reads it to the
end, because Codex keeps only a window with recorded usage and a request
dropped after its headers records none. `ENABLE_CODEX_KEEPALIVE=false` stops
it, and with it Codex reset alerts and scheduled messages. A ping that leaves
the window idle doubles the wait before the next one. Neither loop polls between resets: the reset
watch (`ENABLE_QUOTA_WATCH`) compares the reading before a reset with the one
after it. With the Claude keepalive off, the Claude loop only re-reads its free
usage endpoint every 15 minutes while no window runs. Both usage paths may
refresh the host's OAuth access token.

Notification delivery has three layers:

- Android, iOS, macOS, and Windows can show local notifications while Relay is
  receiving live events; Web can use browser notifications.
- Optional Web Push reaches a subscribed browser after the tab closes.
- Optional FCM reaches configured Android builds after the app is killed.

Linux desktop currently falls back to an in-app message. Fully killed iOS apps
do not have a configured offline push channel in this repository.

## API map

All HTTP `/api/*` endpoints require the imported bearer token. The terminal
WebSocket upgrade requires the short-lived ticket created by its HTTP endpoint.

- Metadata/auth: health, client auth status, agents and their auth state, agent
  options/settings/commands/version/update, diagnostics, device tokens, and shared events.
- Chat: chat, cancellation, history, history search/export, and clear session;
  answering an open question (`POST /api/chat/answer`), adding a message to a
  running turn (`POST /api/chat/steer`), and stopping a background task
  (`POST /api/chat/tasks/stop`).
- Named sessions: list/create, set active, rename (`POST /api/sessions/rename`),
  delete, and always-on pins (`GET /api/sessions/always-on`,
  `POST /api/sessions/always-on`, `POST /api/sessions/always-on/remove`).
- Files/workdir: current workdir, recent workdirs with chat history, absolute
  directory browse, upload, and download.
- Swarms: list/create, update members, delete, history, clear, chat, and cancel.
- Quota: usage (all sources or one), schedules, schedule replacement, and
  cancellation.
- Push: browser subscription/config and FCM device registration.
- SSH terminal: authenticated ticket creation plus the WebSocket PTY transport.
- Browser: authenticated ticket creation plus the WebSocket frame and input
  transport (`/api/browser/ticket`, `/api/browser/connect`).

The route implementations in `server/routes/` are the source of truth when an
endpoint changes.

## Development and builds

### Backend and Web

```bash
cd server
npm install
cp .env.example .env
npm start
```

On Linux, `node-pty` compiles a native addon during `npm install`; install
Python 3, `make`, and a C++ compiler first (for example `build-essential` on
Debian/Ubuntu; `./scripts/install/linux/setup.sh` installs them there when
missing). macOS and Windows use the package's supported prebuilt binaries
when available; when one does not fit, macOS setup opens the Xcode Command
Line Tools installer. Unix hosts also need `zip` for directory downloads.

`server/package.json` allows node-pty's install scripts through npm 12's
`allowScripts` policy, so `npm install` and `npm ci` build it without manual
approval. npm 10 ignores this field. Check the installed addon with
`node -e "require('node-pty')"` from `server/`; if it fails, run
`npm rebuild node-pty`. The backend setup adapters check that it loads and repair
an incomplete installation.

To let the backend serve the Flutter Web client:

```bash
(cd app/shell && flutter pub get && flutter build web --no-pub --pwa-strategy=none --no-web-resources-cdn)
npm --prefix server start
```

The server serves `app/shell/build/web` when present, unless
`RELAY_SERVE_WEB=0`. CanvasKit is bundled locally and the service worker is
disabled to keep the self-hosted client current.

`scripts/dev/restart_backend.sh` restarts only the PM2 backend: it
syntax-checks the backend JavaScript (`SKIP_CHECK=1` skips this), restarts or
recreates `relay-server`, and waits until the port answers.
`scripts/dev/build_flow.sh` also analyzes and tests the client, rebuilds Web
and builds a debug APK.

### Backend sandbox (Docker)

`scripts/dev/backend-sandbox/sandbox.sh` runs an isolated Ubuntu 24.04 container
(`relay-sandbox`, non-root user `relay`, named volume `relay-sandbox-home` for
`/home/relay`) with Node.js 22 and PM2 so release tarballs and `update.sh`
upgrades can be tested without colliding with the host backend. It keeps its
own network namespace and publishes backend port `18787` only on host loopback
(`127.0.0.1:18787`).

```bash
./scripts/dev/backend-sandbox/sandbox.sh build
./scripts/dev/backend-sandbox/sandbox.sh install build/release/relay-backend-linux-macos-v0.2.0.tar.gz
./scripts/dev/backend-sandbox/sandbox.sh status
./scripts/dev/backend-sandbox/sandbox.sh update [version]
./scripts/dev/backend-sandbox/sandbox.sh shell
./scripts/dev/backend-sandbox/sandbox.sh destroy
```

`install` pipes non-interactive choices to `./install.sh` (skip agent CLIs,
disable Web when bundled, open file access, direct network mode on
`http://127.0.0.1:18787`, passphrase from `RELAY_CREDENTIAL_PASSPHRASE` or
`sandbox-pass`), `update` runs the installed `scripts/install/unix/update.sh`
(setting `RELAY_VERSION` when given), and `status` checks `pm2 list` plus the
HTTP status of `http://127.0.0.1:18787/api/health` (401 when a token is configured).

### Windows backend release bundle

Build the backend bundle on Windows x64 using a complete Node.js distribution
(including npm and its license), Git, Flutter and access to the npm registry:

```powershell
.\scripts\release\package_windows_backend.ps1
# Optional: select a different installed runtime or output directory.
.\scripts\release\package_windows_backend.ps1 -NodeDirectory C:\node -OutputDirectory C:\releases
# Reuse a Web build made from the same source instead of rebuilding it.
.\scripts\release\package_windows_backend.ps1 -SkipWebBuild
```

The script writes `build/release/relay-backend-windows-x64-v<VERSION>.zip` and a
matching `.sha256`, taking the version from `server/package.json`. It refuses
to overwrite an existing ZIP. A fresh staging directory copies only allowed,
tracked backend sources, installs production dependencies with `npm ci`, and
audits the application tree before compression. It never copies deployment
state or the checkout's `node_modules`. Staging directories stay under the
output directory for inspection. The bundle manifest records the source HEAD,
Node version, architecture, and lockfile hash; source files include current
working-tree edits. Review those edits before publishing a bundle.

The ZIP carries its own Node.js/npm distribution and preserves dependency
licenses, including Windows `node-pty` binaries. The Windows adapters prefer
`runtime/node` when present; a source checkout continues using Node on PATH.
The bundle provides setup/start/stop/status/uninstall and credential `.cmd`
entry points, with the same state paths and login Scheduled Task as the source
installation. Setup is command-line only, as on Linux and macOS: `setup.cmd`
runs `scripts/install/windows/setup.ps1`, the same menu and six install steps as
`scripts/install/unix/setup.sh`, on top of the operations in
`scripts/install/windows/lib/setup.ps1`: install, reinstall, uninstall, status,
agent installation and token create/delete/list/re-show. The credential
password is typed into the credential generator's own prompt, never passed as
a command argument or written to a file. The bundle
includes `app/shell/build/web`; Node serves it alongside the API, without another Web
server. Setup enables it by default and can turn it off. Tunnel modes download
missing `cloudflared` into `runtime/tools`; selected CLIs use official Windows
installers and require the user to sign in afterward. Uninstall can remove Web
and the bundle-owned tunnel tool and optionally delete a named Cloudflare
tunnel, while retaining backend state and other host software. Keep the
extracted directory fixed, and follow the bundled
README when migrating a deployment to a new directory.

### Desktop clients

Desktop runner projects exist for Windows, macOS, and Linux, but each target
must be built on its own operating system. Windows and Ubuntu release builds
have been exercised; broader Linux distribution and macOS release validation
is still needed before advertising them as packaged releases.

```bash
cd app/shell
flutter run -d windows       # or macos / linux
flutter build windows --release
flutter build linux --release --no-pub
./build/linux/x64/release/bundle/relay
```

Build prerequisites:

- Windows: Visual Studio with Desktop development with C++, Windows SDK, CMake,
  and Flutter. Use an ASCII-only repository path. The repository already adds
  the MSVC coroutine compatibility define needed by the notifications plugin.
- macOS: Xcode, command-line tools, CocoaPods, and Flutter desktop enabled.
- Linux: clang, CMake, Ninja, pkg-config, GTK development packages,
  `libsecret-1-dev`, and a keyring such as GNOME Keyring. On Ubuntu:
  `sudo apt-get install clang cmake ninja-build pkg-config libgtk-3-dev libsecret-1-dev liblzma-dev`.
  The desktop session also needs an XDG desktop portal for file picking.

Typical artifacts, under `app/shell/`, are `build/windows/x64/runner/Release/`,
`build/macos/Build/Products/Release/Relay.app`, and
`build/linux/x64/release/bundle/`. Keep the entire Linux bundle together when
moving it. CI also offers an Ubuntu 22.04-built Linux archive and `.deb` as
workflow artifacts. To build the `.deb` after the Linux release build, run
`./scripts/release/package_linux_desktop.sh` from the repository root; it uses
`dpkg-dev` and `desktop-file-utils`. Build it on Ubuntu 22.04 for releases so
that its system library requirements also work on newer Ubuntu versions.

Install the package with `sudo apt install ./relay-client-linux_<VERSION>_amd64.deb`,
then launch **Relay** from the applications menu or run `relay-desktop`.
Removing the package does not remove the backend or the user's settings.
Store signing and macOS notarization are not configured.

### Android release signing

Android release builds are signed with a keystore described by the gitignored
`app/shell/android/key.properties`; without that file a release build fails rather than
falling back to debug signing. Debug builds need no key. Create the keystore
once, outside the repository, and back it up: every later release must use the
same key, or installed apps cannot be updated in place.

```bash
keytool -genkeypair -v -keystore ~/relay-release.jks -storetype PKCS12 \
  -keyalg RSA -keysize 2048 -validity 10000 -alias relay
```

In `app/shell/android/`, copy `key.properties.example` to `key.properties`, set
`storeFile` to the keystore's absolute path, and fill in both passwords; with a
PKCS12 keystore, `keyPassword` is the same as `storePassword`. Then
`flutter build apk --release` in `app/shell` produces a release-signed APK.

### Release assets

The `CI` workflow checks pull requests on Linux, Windows and macOS. It analyzes
and tests the Flutter client, builds Web, an Android debug APK, Ubuntu and Windows
desktop clients, an unsigned iOS client and the macOS client, tests the backend on Node 22 and 24,
and checks the versions and local documentation links. The `CI complete` check
must pass before a pull request can be merged into `main`. Dependabot reports
vulnerabilities and proposes grouped weekly dependency updates.
CI also blocks high and critical vulnerabilities in production npm dependencies.
Changes to the release or install scripts also build and audit the release
bundles on the pull request without creating a release.

To prepare a release after the changes merge and `CI complete` passes on
`main`, run **Prepare release draft** from the repository's Actions tab, choosing
`main`. It builds the source backend, Ubuntu desktop, Windows, notarized macOS
and signed Android APK bundles (the Android keystore and passwords come from
GitHub Actions Secrets `ANDROID_KEYSTORE_BASE64`, `ANDROID_STORE_PASSWORD`,
`ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`), uploads the signed iOS app to
TestFlight, builds the unsigned iOS IPA, verifies the bundles' contents, certificates and checksums, and
creates a draft for that exact commit. It refuses an existing version tag. From
a terminal, the same workflow starts with `gh workflow run release.yml --ref main`.

The Apple part reads nine Actions Secrets: `APPLE_TEAM_ID`;
`IOS_CERT_P12_BASE64` and `IOS_CERT_PASSWORD` (Apple Distribution certificate
with its key); `IOS_PROVISIONING_PROFILE_BASE64` (the App Store profile named
`Relay App Store` for `io.github.elin66alpha.relay`; the Xcode project's Release
configuration and `app/shell/ios/ExportOptions.plist` name it and the team);
`MACOS_CERT_P12_BASE64` and `MACOS_CERT_PASSWORD` (Developer ID Application
certificate with its key); and `ASC_KEY_ID`, `ASC_ISSUER_ID` and
`ASC_KEY_P8_BASE64` (an App Store Connect API key with the App Manager role,
used by both the TestFlight upload and notarization). The iOS build number is
the workflow's run number, so every upload is higher than the last. To try the
Apple part alone on any branch, without a draft, run
`gh workflow run release.yml --ref <branch> -f apple_only=true`. The build then
appears in App Store Connect → TestFlight after Apple processes it. Because the
Release configuration signs manually, a local `flutter build ipa` needs that
certificate and profile; `flutter build ios --no-codesign` works without them.

If you prefer to sign or re-sign the Android APK locally on the machine holding
the Relay Android release key, check out the draft's commit, set `ANDROID_HOME`
and authenticate the GitHub CLI, then run `./scripts/release/add_signed_android.sh`.
It verifies the draft and source commit, signs in a clean temporary checkout,
checks the APK's version and release certificate, verifies the other downloads,
uploads the APK and replaces `SHA256SUMS`. The signing configuration must use an
absolute keystore path. Both the Actions build and clean local checkout exclude
local `google-services.json`, so the public APK has no Firebase configuration;
deployments using Android FCM must build their own configured client. Review
the completed draft on GitHub before publishing it.
For an unsigned iOS IPA, run **iOS build** manually from the Actions tab; the
downloaded artifact must be signed before installation. It can also be started
with `gh workflow run ios.yml --ref main`.

A GitHub release `v<VERSION>` carries:

- `relay-client-android-v<VERSION>.apk` — `app/shell/build/app/outputs/flutter-apk/app-release.apk`;
- `relay-backend-linux-macos-v<VERSION>.tar.gz` — the root `install.sh` launcher, backend sources and
  Linux/macOS service adapters, without tests, dependencies, or deployment state, plus the
  compiled Web client in `app/shell/build/web`. `./scripts/release/package_backend.sh` builds the
  Web client and writes it with a `.sha256` to `build/release/`; it refuses a
  tree with uncommitted tracked changes.
- `relay-client-windows-x64-v<VERSION>.zip` — the Windows desktop client
  (`app/shell/build/windows/x64/runner/Release/`);
- `relay-client-linux_<VERSION>_amd64.deb` — the Ubuntu desktop client, built on
  Ubuntu 22.04 with a desktop launcher and application icon;
- `relay-backend-windows-x64-v<VERSION>.zip` — see
  [Windows backend release bundle](#windows-backend-release-bundle);
- `relay-client-macos-v<VERSION>.zip` — the macOS desktop client
  (`app/shell/build/macos/Build/Products/Release/Relay.app`, Apple silicon and
  Intel), signed with Developer ID, notarized and stapled, so it opens with a
  double-click. It keeps credentials in the login keychain;
- `relay-client-ios-unsigned-v<VERSION>.ipa` — the iOS client without a signature. Sign
  it while installing, for example with Sideloadly or AltStore; an app signed
  with a free Apple ID expires after seven days;
- `SHA256SUMS` — `sha256sum` of every asset above.

The signed iOS app is distributed through TestFlight. The draft's notes start
with an English and Chinese iOS note: ask the author for the TestFlight link,
and the IPA is unsigned.

## Configuration

### Refreshing application icons

`app/core/assets/icon.png` is the transparent master. After replacing it, run
`dart --packages=.dart_tool/package_config.json ../../scripts/dev/generate_icons.dart`
from `app/shell` (after `flutter pub get`) to export the
Android, iOS, macOS, Web, and Windows assets into the shell. The Windows ICO includes 16, 24,
32, 48, 64, 128, and 256 pixel images. iOS and maskable Web exports use an opaque
navy background; other exports retain the master's transparency. Rebuild each
client to embed its new assets. The Linux `.deb` uses the 16–512 pixel PNGs
exported for the macOS desktop icon.

### Refreshing README screenshots

`docs/screenshots/` holds the seven README screenshots in English and, with a
`-zh` suffix, in Chinese: `relay-overview-web` and `relay-chat-web` at
1440×960, and `relay-chat-mobile`, `relay-swarm-mobile`,
`relay-files-mobile`, `relay-settings-mobile` and `relay-tutorial-mobile`
at 800×1640 (a 400×820 viewport at 2×). Both READMEs
reference them by name, so a recapture only replaces the files. To recapture
all fourteen with the existing Ferrari wallpaper:

```bash
(cd app/shell && flutter build web --no-pub --pwa-strategy=none --no-web-resources-cdn)
node scripts/dev/readme_screenshots.js docs/farrari.png
```

The script:

1. Rebuilds `/tmp/relay-demo`: the demo workspace
   `projects/aurora-api`, a copy of the tracked `server/` code (none of the
   local deployment state), and seeded state. The seeded state is a Relay Demo
   token, the Main, Release notes and Flaky tests Claude Code sessions with the
   invoice-race conversation, and the Release readiness Swarm (Lead, Reviewer
   and Docs). The wallpaper image is also copied into the workspace as
   `ferrari.png` for the image preview capture.
2. Starts that backend on `127.0.0.1:8790` (`DEMO_PORT` changes it) with the
   quota watch and keepalive off and none of the shell's `PORT`, `HOST`,
   `RELAY_*` or `ENABLE_*` settings, so the running deployment is not touched.
   It serves the Web build from `app/shell/build/web`. A second local server
   on `127.0.0.1:8791` (`DEMO_PORT + 1`) serves the translated Aurora billing
   dashboard that Relay's Browser opens for its capture.
3. Opens headless Chromium with Playwright and, in local storage, sets the
   dark theme, the language and the Relay Demo credential. It also stores the
   wallpaper, prepared the way the Web client prepares an import, at dark
   opacity 0.6 (`WALLPAPER_DARK_OPACITY` changes it).
4. Navigates using coordinates and accessible button labels, including the
   localhost dashboard and the workspace image preview (`--mobile-zh` set
   only), writes the screenshots and stops both demo servers. Browser
   captures verify navigation and streamed frames; image captures wait for the
   image preview to render, tutorial captures wait for the article list, and
   quota captures wait for all usage queries to finish.

Playwright is not a repository dependency. The script installs a pinned
`playwright-core` and its Chromium into the temporary directory and the
Playwright browser cache on first use; set `PLAYWRIGHT_CORE` to use an existing
`playwright-core` module instead. The isolated backend receives that same
Chromium executable through a demo-only `RELAY_BROWSER` launcher, using
Playwright's `--no-sandbox` setting for the localhost demo; a separate host
Chrome install is not required. This does not change the deployed backend.

Chat times are today's date at fixed hours, shown in UTC. The quota bars show
the backend machine's real Claude Code usage, and the agent dots show
which CLIs are installed there. Chinese shots use translated conversation
text, session names and Swarm nicknames as well as the Chinese app language.
When the drawer or Home layout changes, check the tap coordinates and accessible
button labels for the selected capture mode in the script, then review every
image before committing it.

For a separate set of ten Chinese 9:16 phone images (home, chat, empty chat,
Swarm, files, browser, image preview, machine details, quota usage and
settings), use the same script with `--mobile-zh`:

```bash
node scripts/dev/readme_screenshots.js docs/farrari.png --mobile-zh
```

This writes 1080×1920 PNGs (432×768 viewport at 2.5×) under
`docs/screenshots/mobile-zh-9x16/`, preserving the README captures. Wallpaper
settings remain dark opacity 0.6, light opacity 0.8, blur 6 and tint 0.55.

### Testing the Web client in a real browser

`scripts/dev/web_smoke.js` drives the built Web client in headless Chromium
(Playwright, installed on demand like the screenshot script) against the
running backend, not a demo copy:

```bash
(cd app/shell && flutter build web --no-pub --pwa-strategy=none --no-web-resources-cdn)
node scripts/dev/web_smoke.js
```

It creates a temporary `relay-web-test` token and deletes it afterwards, works
only in `~/playground/relay-web-test/`, names everything it creates
`[web-test] …` and deletes those afterwards, and sends one short message to
Claude Code on the cheapest model. It visits home, chat, files, browser and
settings at desktop and phone sizes and exits 1 on any console error, page
error, failed request or HTTP status of 400 or more. Screenshots go to
`~/playground/relay-web-test/shots/`; they show real conversations, so
keep them out of the repository. `RELAY_TEST_URL` points it at a backend other
than `http://127.0.0.1:8787`. `scripts/dev/lib/relay_web.js` holds the shared
helpers for throwaway exploratory scripts; the agent workflow is in
`.claude/skills/relay-web-test/SKILL.md`.

### Backend settings

`server/.env.example` documents supported deployment settings. The most useful
groups are:

- identity/network: `PORT`, `HOST`, `PUBLIC_BASE_URL`, tunnel variables;
- execution: `RELAY_DEFAULT_DIR`, `AGENT_TIMEOUT_MS`, `PROMPT_MAX_BYTES`,
  `RELAY_MODEL_DISCOVERY`, `CODEX_HOME`, `RELAY_TERMINAL_SHELL`, and terminal
  idle/buffer limits;
- agent sessions: `RELAY_CLAUDE_IDLE_MS`, `RELAY_CLAUDE_MAX_LIVE`,
  `RELAY_CLAUDE_BIN`, `RELAY_AGENT_IDLE_MS`, `RELAY_AGENT_MAX_SESSIONS`;
- Swarms: `RELAY_SWARM_MAX_HOPS`;
- security/files: `CORS_ALLOW_ORIGIN`, `RELAY_FS_ROOTS`, upload/download caps;
- usage: quota watch, poll interval, HTTP/probe timeouts and backoff;
- offline push: VAPID keys and `FCM_SERVICE_ACCOUNT_FILE`.

The default workdir for a new device is `~/Relay`;
after first use, each device persists its own selection.
