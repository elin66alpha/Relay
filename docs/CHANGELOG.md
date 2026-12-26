# Changelog

## 0.2.3 - Unreleased

### Added

- **Codex** supports switching workspaces within the active ChatGPT login.
  Solo chats and reset schedules stay separate. All devices on the backend
  follow the switch. Model controls show the available Standard, Fast and
  Ultrafast tiers. Quota usage reads the official Codex rate limits.

- **Ultracode**: the Effort page for Claude Code has an Ultracode switch, off by
  default and saved per session. With it on, Claude plans multi-agent workflows
  for larger tasks at the chosen effort level; they run in the background and
  answer as a background reply. It uses quota much faster. Needs Claude Code
  2.1.284 or later and a model with Extra high effort. `relay_agent_settings` in
  Relay MCP can set it too.
- **Claude can ask you**: when Claude Code has a question or a finished plan, a
  card appears in the reply. Tap a choice or type an answer and the same turn
  goes on; approving a plan picks the permission it runs on. With the workspace
  closed on every device, a notification says that an answer is needed. After 30
  minutes without an answer Claude carries on alone. Swarms, scheduled messages
  and Relay MCP never wait.
- **Send now**: a queued message has a Send now link that puts it into a running
  Claude or Codex solo turn.
- **Background tasks**: while Claude Code has background tasks, their count
  shows above the composer and opens a list with Stop for each.
- **Slash commands**: typing `/` with Claude Code lists its commands and filters
  them as you type.
- **Relay MCP**: `relay_steer` adds a message to a running turn; replies list the
  background tasks Claude still runs, and `relay_cancel` can stop one of them.
- **Auto permission** for Claude Code: Claude checks each action and refuses
  risky ones. Not offered on an isolated install.

### Changed

- **Claude Code defaults**: new chats use the Bypass permission and Medium
  effort (were Auto-accept edits and High). Chats with saved settings, and chats
  created from them, keep theirs. Isolated installs stay on Auto-accept edits.
- **Claude Code settings without a restart**: model, effort, permission, Fast
  mode and Ultracode change on the running process, so background tasks
  survive. Only a change to or from Bypass, or Ultracode under Auto-accept
  edits, still restarts it.
- **Claude Code model list** comes from the CLI itself, with the effort levels
  each model has. The Fast switch is off with a reason when the model or the
  account does not have it.
- Claude Code replies appear as they are written, and a turn's own quota
  reading updates the quota strip without another query. Chat history is written
  to disk less often while a reply streams.
- Updated the Claude Agent SDK to 0.3.358.
- **Codex keepalive, no quota polling**: Codex showed a fresh five-hour
  countdown every time Relay or the ChatGPT app opened, because Codex keeps
  only a window with recorded usage and Relay's quota probe hung up after the
  response headers, so it recorded none. Codex quota now comes from the
  read-only endpoint the Codex CLI uses (no model, no quota), and Codex has a
  keepalive like Claude's: when the window is idle the backend sends one
  minimal request, reads it to the end, then sleeps until just after the next
  reset. The backend no longer checks quota every five minutes
  (`QUOTA_POLL_MS` is gone); reset alerts and scheduled messages come from one
  reading shortly before and one just after each reset. Turn the Codex
  keepalive off with `ENABLE_CODEX_KEEPALIVE=false`; Codex reset alerts and
  scheduled messages then stop too.

### Fixed

- An API error, a usage limit or an expired login in Claude Code was stored as
  a normal reply. It now shows as a failed turn with its reason; text written
  before the failure is kept, and an expired login shows the sign-in notice.
- A command Claude Code was not allowed to run now shows among the steps as
  `Blocked`.
- Relay MCP: `relay_agent_settings` without a `sessionId` changed Main, while
  `relay_chat` used the active session, so a permission set for a new session
  did not apply to it. Both now use the active session.
- The Web client with push enabled showed no notice when another session in the
  open workspace finished.

## 0.2.2 - 2026-11-24

### Fixed

- **Windows app update**: Update on Windows downloaded the release and closed
  the app, which then stayed closed and reopened on the old version, so 0.2.0
  and 0.2.1 could never update themselves. Dart's detached mode starts programs without a
  console, and Windows PowerShell then exits without running anything. The app
  now starts the replacement script through `cmd start`, which gives it its own
  hidden console. The script is a UTF-8 `.ps1` with a BOM so non-ASCII folder
  names survive, imports Windows PowerShell's own Archive module (an app
  started from PowerShell 7 otherwise loads PowerShell 7's, which fails), retries
  unpacking, and logs failures to `relay-client-update.log` in the temp folder.
  Windows clients on 0.2.0 or 0.2.1 need to install 0.2.2 by hand once.
- **Antigravity logged out after a restart over SSH**: restarting the backend
  from an SSH shell (`pm2 restart --update-env`, then `pm2 save`) left that
  shell's `SSH_*` variables in the backend for good. agy then treated every
  conversation, quota check and agent started from Relay as an SSH login and
  kept its token in a file instead of the keyring the host's own agy uses, so
  it reported "not logged in" while agy worked in a terminal. The backend now
  drops those variables, and stale `ANTIGRAVITY_*` ones from an agy tool shell,
  at startup; `SSH_AUTH_SOCK` stays.
- **Claude on macOS**: Claude Code keeps its login in the macOS login Keychain
  instead of `~/.claude/.credentials.json`, so a macOS backend showed Claude as
  not logged in and could not read its quota. Login status now checks the
  Keychain item (attributes only), and quota and keepalive read the token from
  the Keychain and write a refreshed one back there
  (`server/lib/claude-credentials.js`). The first read asks the Mac to allow
  `security` access.
- **Backend install and update** (a review of the Linux, macOS and Windows
  install flow):
  - Linux setup offers to register PM2's systemd unit (`pm2 startup`), so the
    backend and tunnel come back after a reboot; before, nothing restarted them.
  - The macOS LaunchAgent runs the `node` setup found by its full path, with
    its folder first on the service PATH, so a Node.js from nvm, fnm or Volta
    (and the CLIs npm installs beside it) works under launchd.
  - Creating a token or showing a QR again with a Quick Tunnel on macOS or
    Windows used the URL from before the tunnel last restarted, because the
    credential script read only PM2's logs. It now reads the LaunchAgent and
    Windows `logs\` tunnel logs too, and the Windows menu no longer passes the
    stale `PUBLIC_BASE_URL`.
  - A Windows backend that exits starts again within five seconds
    (`server/scripts/keep-running.js`); its logs are appended, so a restart no
    longer erases the crash.
  - `scripts/install/unix/update.sh` skips a release the installation already
    has, installs the new dependencies (`npm ci --omit=dev`) in a staged copy
    before touching anything, restarts only the backend through the new
    release's adapter, and puts the previous version back when the backend does
    not answer within 30 seconds or a run was interrupted. This protects
    updates made from 0.2.2 onwards; updating to 0.2.2 still runs the
    installed version's updater.
  - The app says when a backend update has not finished after ten minutes,
    instead of quietly offering the button again.
  - Linux and macOS setup lists agents from the backend
    (`server/scripts/setup-status.js`, formerly `windows-setup.js`), which adds
    Antigravity; installs release dependencies without development tools; asks
    for the port; and checks a direct address like Windows does. Every setup
    defaults to Tailscale on a tailnet, warns that a Quick Tunnel URL changes,
    and names the folder Relay is already installed from, with the command that
    upgrades it, instead of reinstalling over it with new tokens.
  - Linux setup names Node.js or cloudflared in its sudo prompt instead of
    curl, and on non-apt distributions says Node.js is missing. macOS setup no
    longer requires the Xcode Command Line Tools: node-pty ships prebuilt for
    macOS.
- **Swarm recovery after going offline**: when a Swarm transcript reload failed
  with a network error (for instance while a device was briefly offline during
  a round), the controller showed the network error banner and never reloaded
  again, leaving typing indicators and the banner stuck after the connection
  returned. Selected-swarm reloads now retry with backoff (2 s to 30 s) on
  network errors and clear their reload error once history loads again without
  clearing unrelated send errors.

## 0.2.1 - 2026-11-19

### Fixed

- **Non-ASCII work directories**: a work directory whose path holds Chinese or
  other non-ASCII characters no longer disconnects the app. HTTP header values
  must be ASCII, so the Flutter client, the backend peer client and Relay MCP
  now percent-encode `X-Workdir` (`encodeURI`) and the backend decodes it,
  falling back to the raw value.
- **Drawer session spinner**: a session running in the background no longer
  spins in the drawer after its reply finished when the shared event stream
  dropped the `agent_done` event; the app re-checks background turns against
  history every 5 seconds.

### Changed

- iOS and macOS use the bundle ID `io.github.elin66alpha.relay`; Android,
  Linux and internal channel names keep `dev.relay.app`. macOS keeps app data
  per bundle ID, so the macOS app starts without the machines saved by 0.2.0.
- **Apple signing**: a manual **Prepare release draft** run signs the iOS app
  with the Apple Distribution certificate and uploads it to TestFlight (build
  number = the workflow's run number), and signs the macOS app with Developer
  ID, notarizes and staples it. The signing material comes from nine Actions
  Secrets. The `apple_only` input does just this on any branch, without a
  draft. Pull requests still build both apps unsigned.
- On iOS, **Check for updates** points to TestFlight. Releases still carry the
  unsigned IPA, and their notes say in English and Chinese to ask the author
  for the TestFlight link.

## 0.2.0 - 2026-11-18

### Added

- **Demo mode**: **Try the demo** on the empty-credential screen activates an
  in-memory demo machine (`https://demo.relay.invalid`) backed by
  `DemoHttpClient` (Claude Code and Codex with streamed simulated replies,
  disabled SSH/Browser entries, a **Demo mode** banner with **Exit demo**,
  automatic removal when importing a real machine, and an author GitHub contact
  link on the welcome screen and in Settings → About).
- **Browser new tabs**: a tab the page opens (`target="_blank"`,
  `window.open`) opens loopback URLs in the streamed tab. External web addresses
  open in the device's browser after confirmation; an info
  button in the browser's app bar lists its capabilities and limits.
- **Setup browser check**: setup step 1 (Linux, macOS, Windows) runs
  `server/scripts/check-browser.js`, the backend's own browser lookup, and when
  no Chrome, Chromium or Edge is found reminds how to install one and continues.
- **Tailscale network mode**: setup's network menu adds 4) Tailscale, which
  reads `tailscale ip -4` and uses `http://<tailscale-ip>:<port>` for native apps, binding only the
  tailnet IP (Web uses a configured HTTPS proxy hostname); without Tailscale signed in it shows the menu
  again. The backend's plain-HTTP warning treats 100.64.0.0/10 as private.
- **Tutorial** on Home and in Settings is a searchable library of articles,
  one per feature, grouped by area (getting started, backend setup, chat,
  agents, Swarms, files, machine and tools, usage and notifications, app
  settings, advanced). Each article is a Markdown file under
  `app/core/assets/tutorial/{en,zh}/`, so editing a file updates the in-app
  tutorial with the next release; `scripts/release/check_docs.js` checks that
  both languages hold the same articles and that their links resolve. The
  search matches every word of the query in titles, summaries, keywords and
  text. The credential screen's deploy guide opens the **Deploy the backend**
  article; the old step lists are gone.
- The file browser switches between disks: when the backend has more than
  one, the first breadcrumb opens a menu of them. On Windows these are the
  drive letters, so `D:\` is reachable without leaving `C:\` through a chat
  link; on macOS and Linux they are `/` plus each mounted disk (`/Volumes/…`,
  `/media/…`). `GET /api/workdir/browse` reports them as `drives`, the same
  disks the machine page lists. Isolated installs and roots outside
  `RELAY_FS_ROOTS` report none, and an older backend without the field browses
  as before. A disconnected network drive cannot hold up a listing: probes run
  once per 30 seconds and a listing waits at most 1.5 seconds for one.

- The app installs its own updates. When a newer release exists, a dialog at
  start-up (and Settings → About → Check for updates) offers to download it:
  Android opens the system package installer, Windows replaces the app's files
  and restarts it, Linux opens the `.deb` in the software installer and macOS
  unpacks the new app in Downloads. iOS still only reports the release, and
  the Web client updates with its backend.
- The backend updates and restarts from the app: Machine details shows the
  backend's Relay version and, when a newer release exists, **Update to
  \<version\> and restart**. `POST /api/backend-update` runs the same in-place
  upgrade as the host commands (`scripts/install/unix/update.sh` on Linux and macOS, the new
  `update.cmd` on Windows), keeping `server/.env`, tokens, chats and settings;
  `GET /api/machine` reports `version`. A backend running from a git checkout
  refuses (`UPDATE_UNSUPPORTED`).
- Windows backend: `update.cmd` upgrades the installation in place from the
  latest release, checked against `SHA256SUMS`, or from a ZIP downloaded by
  hand (`update.cmd -Archive <zip>`). The tunnel keeps running.

### Changed

- Release downloads use `relay-client-*` for the five clients and `relay-backend-*` for the two backend archives. On Linux and macOS, extract the tarball and run its `./install.sh`. Windows setup stays inside the backend ZIP.

- Windows backend setup is command-line only, like Linux and macOS: the
  graphical `Setup.exe` is gone, and `setup.cmd` runs the same menu and the
  same six install steps as `setup.sh`, including the open/isolated file
  access choice. `update.cmd` deletes the `Setup.exe` left by an older release,
  and `bundle-info.json` no longer has a `setupGui` field.
- Windows setup makes the agent CLIs it finds callable from any new terminal:
  it appends their folders (such as `%APPDATA%\npm`, where Codex and OpenCode
  install) to the user PATH, plus the bundled Node when the host has none,
  since npm's command shims need `node`. Uninstall removes only those entries.
  `t` in the `setup.cmd` menu opens a
  PowerShell with the backend's PATH and lists each CLI's sign-in command.

### Fixed

- Browser sessions no longer stall with no picture when Chrome emits the first
  screencast frame (or early navigation event) in the same response as starting
  the screencast.
- Windows desktop SSH terminal accepts typed characters (`xterm` now passes the Flutter view id when attaching text input).
- On Windows, `update.cmd`, `start.cmd` and `setup.cmd` no longer hang after
  "backend started" when their output is captured (a CI job, an agent, a pipe).
  The backend used to inherit the caller's output pipe, so the caller waited
  for the backend to exit. Background processes now inherit only their log
  files. An upgrade from an earlier release still runs the old script once.
- Windows `update.cmd` no longer half-deletes an installation: it refuses, and
  changes nothing, while another process runs from the folder or holds the
  backend port; it waits until the new backend listens and otherwise puts the
  previous version back; and it removes scripts and modules a release no
  longer ships instead of leaving them to load.
- Windows PID files record the process start time. After a reboot a reused
  PID no longer stops Relay from starting at logon, and `stop.cmd` or an
  update no longer kills the unrelated process that received it.
- A Windows backend runs CLIs that npm installed as `.cmd` launchers, such as
  Codex. Node cannot start a batch file without a shell, so chat failed with
  `spawn codex ENOENT`, the model page showed no CLI version, the model list
  fell back to the built-in models, and **Update CLI** failed with no message.
  Relay now runs the script or binary the launcher wraps, and a failed update
  reports why.
- Windows setup no longer corrupts `server\.env`: Windows PowerShell 5.1 read
  the BOM-less UTF-8 file in the ANSI code page and wrote it back as UTF-8, so
  every setting written by Setup re-encoded the non-ASCII comments until the
  file grew to megabytes. To repair an affected `.env`, replace its overlong
  `#` comment lines with the matching lines from `.env.example`; setting
  values were never changed.
- The Windows backend runs on the bundle's own `runtime\node` again; a Node.js
  on the user PATH had taken precedence over it.
- A quota source whose CLI is not signed in (for example Claude Code with no
  `claude login`) is queried at most once per backoff window and its failure
  is logged once, instead of every few minutes by the usage cache, the quota
  watcher and the Claude keepalive.

## 0.1.12 - 2026-11-15

### Added

- **Browser for localhost** in the drawer: view and interact with pages served on
  the backend host's `localhost` (`localhost`, `127.0.0.1`, `[::1]`, or a port)
  via headless Chrome, Chromium, or Edge (`RELAY_BROWSER`) streamed over a
  single-use WebSocket ticket. Adapts layout and touch/mouse input to the
  client device, includes a soft-keyboard input bar, auto-accepts JavaScript
  dialogs as notices, and keeps the session for 10 minutes after leaving.
- **Tappable links in solo chat**: Markdown file links (including `:line` or
  `#Lline` suffixes) open the file preview or File System for directories, and
  web links (`http`, `https`, `mailto`) open in the system browser after a
  confirmation dialog showing the full URL.
- **Markdown and image previews** in File System: Markdown files up to 20,000
  characters render by default (without loading embedded images) with a toggle
  to view source; supported images (JPG, PNG, WebP, GIF, BMP, ICO up to 20 MiB
  and 40 MP) open in a zoomable viewer.
- **Background replies for Codex and Antigravity**: Codex child-agent
  completion replies and Antigravity (`agy`) background turns (timers,
  subagents, or background commands) now appear in solo chat and support Stop.
- **Same backend setup on macOS as on Linux**: the one-line `install.sh`
  command installs and upgrades a macOS backend too, and macOS setup now has
  Linux's menu (reinstall, uninstall, status, agent CLIs, tokens) and its six
  install steps, including installing missing Node.js, `zip` and `cloudflared`
  with Homebrew and asking whether to serve the Web client. Both run
  `scripts/install/unix/`; the `linux/` and `macos/` commands are unchanged,
  and macOS keeps its LaunchAgents.
- **File access choice in Linux and macOS setup**, as on Windows: a new step
  asks for Open (every file the backend user can reach) or Isolated (work
  directories, the file browser and agents stay inside `<install>/workspace`,
  written as `RELAY_WORKSPACE_ROOT`). Status shows the choice.
- Windows Setup.exe can install Antigravity (`agy`) with Google's official
  Windows installer, alongside the other agent CLIs.

### Changed

- Linux Quick Tunnel setup points cloudflared at `127.0.0.1` instead of
  `localhost`, as macOS already did, so it reaches the backend's IPv4 bind.
- The macOS desktop client now requires macOS 11 or later (Firebase 5).
- The Android APK is built and signed by the release workflow from GitHub
  Actions Secrets, with the same release certificate as before.
- Dependencies: Express 5, dotenv 18, web-push 4, Firebase 5 / Firebase
  Messaging 17, file_picker 13, and flutter_secure_storage 10, which migrates
  existing Android data to its new ciphers. flutter_secure_storage 11 waits
  for a later release so that migration can run first.

### Fixed

- Show a clear message when a connected backend is older than the client and
  lacks a requested route (such as creating a folder) instead of raw HTML 404
  text.
- iOS downloads now save to the app's Documents folder and appear in
  Files → On My iPhone → Relay.
- Returning Home from the drawer no longer blocks while an agent turn is running;
  the turn continues on the backend.
- Resuming the app from the background reconnects the event stream and pulls
  history once so turns finished from another client appear automatically.
- Windows backend: Setup.exe in a partly extracted bundle now names the missing
  file and asks for a complete extraction instead of failing with
  `Cannot find module ...windows-setup.js`. The ZIP now stores Setup.exe last
  and uses standard `/` entry paths.
- Windows backend: installing without administrator rights no longer stops at
  Step 4/5 with `Access is denied`; the logon task is limited to the current
  user, and if it still cannot be registered, setup warns and continues.
- Windows backend: Setup.exe no longer stays on "Running" after Install,
  Reinstall or Start finishes. The started backend inherited Setup.exe's output
  pipes, so Setup.exe waited for them to close forever.
- Windows backend: once Relay is installed (a device token exists or the
  backend is running), Setup.exe disables Install and points to Reinstall
  instead of failing with "Relay is already running".
- Windows backend: logs now live in `logs\` inside the extracted directory.
  Setup.exe saves everything it shows to `logs\setup.log`, so a failed install
  leaves a record; backend and tunnel output moved there from
  `%LOCALAPPDATA%\Relay\logs`, which is left untouched.

## 0.1.11 - 2026-11-09

### Added

- Antigravity (`agy`) as a sixth agent, between OpenCode and Hermes. Install a
  host CLI supporting `agy acp --process-per-session` and sign in with
  `agy acp --login`. Conversations stream, resume and run concurrently with
  isolated session workers, separate model and reasoning-effort controls, and
  cautious or auto-approve permission tiers.
- Relay MCP (`mcp/`): a dependency-free stdio MCP server for personal agents.
  It signs in with a credential JSON and its password, like the app, refuses
  Cloudflare Quick Tunnel URLs, and maps the app's features (except wallpaper)
  onto 17 tools; long agent turns return a request id to poll with `relay_task`.
- Antigravity subscription quota in Usage and the composer strip, with Gemini,
  Claude/GPT and Argon buckets shown separately. Quota reads the host CLI's
  running local service and retains stale cached results when it stops.

### Changed

- Antigravity model lists refresh from the host CLI; saved model variants retain
  their model and effort when moving to separate controls.
- Updated the English and Chinese setup guides for Antigravity. Quota schedules
  remain available for Claude Code and Codex.
- File System keeps its path breadcrumbs visible while scrolling, adds a `..`
  parent row, and offers a work-path chip to return to the active project.
  Refresh and hidden-file controls are in the app bar; the current work
  directory is marked in directory listings.
- The current workspace on Home and the chat title open File System. Selecting
  a different recent workspace switches the active project. The Swarm work-tree
  picker also includes a `..` parent row.

### Fixed

- Switching machines clears the previous machine's recent directories and
  rejects stale refresh results and directory actions.
- Windows UNC breadcrumbs preserve the server and share as one absolute root.
- Refresh retries a failed initial workdir request without reopening File System.

### Security

- The file API denies access to Antigravity's OAuth credential file and backup
  copies. Agent status and quota responses keep credentials and account details
  on the backend host.

## 0.1.10 - 2026-10-29

### Added

- Releases include an Ubuntu desktop package (`.deb`), a macOS desktop client
  and an unsigned iOS app (`.ipa`) to sign while installing.

### Fixed

- The macOS client can save machine credentials, pick files and save
  downloads to the Downloads folder without an Apple developer signature.

### Changed

- Backend setup now requires Node.js 22 or newer; Node.js 18 and 20 are no
  longer supported upstream. Linux setup offers Node.js 24 when an upgrade is needed.
- Updated locked backend dependencies to pick up available security fixes.
- Updated the Claude Agent SDK, Firebase Admin and other backend
  dependencies, client plugins (including local notifications 22) and the
  CI actions, which now run on Node.js 24.
- The repository is grouped by role. The Flutter client is `app/`:
  `app/core` is the `relay_core` package with every screen, controller, test
  and asset, and `app/shell` is the runnable app with `main.dart` and the
  Android, iOS, Linux, macOS, Windows and Web projects. Every script is under
  `scripts/`: `scripts/install/{linux,macos,windows}` (formerly `backends/`,
  `scripts/setup.sh` and `scripts/install.sh`), `scripts/release/` and
  `scripts/dev/`. `SECURITY.md`, `CHANGELOG.md`, the backend install guides
  and the Windows bundle README moved to `docs/`, and README screenshots to
  `docs/screenshots/`. `ENGINEERING.md` and `AGENTS.md` stay at the root.
- From a copy of the repository, setup is now `./scripts/install/linux/setup.sh`,
  `./scripts/install/macos/setup.sh` or `.\scripts\install\windows\setup.ps1`.
  The one-line Linux install command is unchanged.
- The backend serves the Web client from `app/shell/build/web`, and both
  backend release bundles carry it there. Upgrading with the one-line Linux
  installer removes the old `backends/` and `build/web` directories.
- Windows updates work as before: extract the new bundle into its own folder
  and run Reinstall there, which points the login task at the new scripts.

## 0.1.9 - 2026-10-26

### Added

- Cursor as a fifth agent, listed between Codex and OpenCode. It runs the host's
  `agent` CLI over ACP, signed in with the CLI's own `agent login` (or
  `CURSOR_API_KEY`). The model picker lists the account's Cursor models,
  defaulting to Auto, with each model's own effort levels and the Fast switch;
  permission tiers are Bypass (full auto), Plan only and Ask only. Each distinct
  model choice runs in its own Cursor process, so conversations on different
  models run at the same time. Relay's Cursor uses its own config directory,
  `server/cursor-config/`, so choices made in Relay never change the host's
  Cursor defaults. Quota Usage and the composer strip show Cursor's included
  usage.
- A hardware card on Machine details: CPU, memory and GPU names, used and total
  space of every local disk, and live mainboard, SSD, CPU and GPU temperatures
  where the host exposes them, refreshed every 10 seconds while the page is open.
- The source backend setup package includes the compiled Web client, served at
  the backend address. `RELAY_SERVE_WEB=0` in `server/.env` turns it off, and
  Linux install asks (default on). `scripts/package_backend.sh` builds that
  package. The Windows backend bundle also includes Web, served by Node with
  the API, plus a native `Setup.exe` with Linux-equivalent install/reinstall,
  uninstall, service status, optional agent CLI installation, Web selection,
  three network modes and device token management. No extra Web server or
  downloaded GUI runtime is needed. macOS serves bundled Web by default.
- Linux `setup.sh` is a menu: install, reinstall, uninstall, service status
  (address, tunnel hostnames, Web client, agent state, tokens), and create,
  delete, list or re-show a device token. `npm run credential` gains `--delete
  <id>` and `--show <id>`.
- One-line Linux install: `curl -fsSL https://github.com/elin66alpha/Relay/releases/latest/download/install.sh | bash`
  downloads the latest release's setup bundle, checks it against `SHA256SUMS`,
  unpacks it into `~/relay` (or the chosen directory, `RELAY_DIR`) and runs
  setup. Running it again upgrades in place, keeps `server/.env`, tokens,
  chats and settings, and restarts the backend. `install.sh` is a release asset.
- Linux setup can install the agent CLIs: it shows which of Claude Code, Codex,
  Cursor, OpenCode and Hermes are installed, installs the ones picked with each
  CLI's official installer, and prints their login commands. Install runs this
  step, and the menu has it as its own entry, so token entries move to 6-9.

### Changed

- Codex lists Full access once: its Bypass tier, which ran the same unsandboxed
  mode, is gone, and conversations saved with it keep full access.
- Linux setup opens each step and menu with a banner and marks every question,
  so the choices stand out from installer output.
- Linux setup checks the Node.js version and, on Debian and Ubuntu, offers to
  install missing prerequisites with `sudo apt-get`: Node.js 24 from
  NodeSource, PM2, `zip`, the PTY build tools, and `cloudflared` for tunnel
  modes. Before, it stopped at the first missing tool, and accepted any
  Node.js version despite asking for 18 or newer. It refuses to run under
  `sudo`, which would make the backend and its files belong to root.
- ACP agents (OpenCode, Hermes, Cursor) start a new message after each tool
  call, as Claude Code and Codex do, instead of running the text on either side
  together.
- Relay answers ACP approval requests with "allow once" instead of "allow
  always", so Cursor no longer adds commands to the host user's own CLI
  allowlist.
- The model page lists main models first. Cursor models outside the plan's
  included usage, and older Claude Code and Codex models, move to a second
  page opened from the bottom of the screen. The Swarm form lists main models
  only.
- OpenCode's model list comes from the host's `opencode models`, so it stays
  current as OpenCode's free models change and includes every API provider
  configured in the host's OpenCode. Hermes gains a Model entry showing the
  model configured on the host.
- Linux `uninstall.sh` also removes the Web client, offers to delete the named
  Cloudflare Tunnel, and asks before removing PM2, `cloudflared` or Node.js.

### Fixed

- Failed or oversized uploads remove their temporary files before reporting an
  error, including when the upload fails before the temporary file opens.
- Claude Code no longer shows a false "log in again within a day" warning on
  Machine details. Relay reports no login deadline, because every supported CLI
  refreshes its own tokens.
- Deleting or clearing a Cursor conversation removes its session directory
  under `server/cursor-config/acp-sessions/`.
- The file API refuses Cursor's `auth.json`, like the Claude Code and Codex
  credential files.
- The backend finds Claude Code, Codex and every other agent CLI in
  `~/.local/bin` when the service's PATH lacks it, as with a PM2 PATH saved
  before the CLI was installed. CLI version, update, model discovery and the
  diagnostics report use the same lookup.
- Switching to another backend reloads that host's agent list, so agents no
  longer stay marked unavailable from the previous one.
- The app keeps its current work directory per backend. It used to send one
  host's path to every backend, which then failed with `EACCES: permission
  denied, mkdir` when that path was not writable there. After updating, each
  backend opens at its default work directory until one is chosen there.
- Machine details shrinks narrow labels and the agent buttons instead of
  breaking words across two lines on portrait phones.

## 0.1.8 - 2026-10-17

### Added

- A **What's new** entry on Home, above Tutorial, explaining each version's
  highlights in plain language, with smaller notes for other changes.
- A dedicated **Wallpaper** editor for one device-local image shared by all
  chats, with an explicit **Save** button, a smooth current-theme opacity slider,
  live preview, and loading indicators while images are imported and processed.
  Android, iOS and desktop keep the original image at full resolution in the
  app directory; the Web stores a compressed copy of up to 256 KiB.
  On the chat, home and Swarm pages everything over the wallpaper, including
  headers, banners and home cards, shares one readable acrylic tint; other pages
  show the wallpaper behind the same acrylic with solid content, and an empty
  chat shows only the wallpaper.
- Rename any session except Main from the drawer, keeping its history, position,
  and active selection, even during a running turn.
- Copy settled messages in solo chat. Edit your own messages to put their text
  back in the composer without changing history or sending automatically.
- Read-only file previews for the first 512 KiB of UTF-8 text, with syntax
  highlighting for supported code up to 20,000 characters.
- Attach files from the solo-chat **+** menu: upload to the workspace's
  `.relay/uploads/` directory and add their paths to the draft. The upload API
  accepts `mkdir=1` to create missing workdir-relative directories and parents.
- A context usage line above the solo-chat composer showing used tokens and
  the model's context window, with `?` for unknown values and remembered window
  sizes for new conversations.

### Changed

- **Update CLI** moved from the model and effort pages into the composer's
  **+** drawer, whose eight actions now sit in a 2x4 grid on every screen size.
- Android release APKs are signed with a dedicated release key instead of the
  debug key. Uninstall a previously installed Relay APK once before installing
  this version, then import the machine credential again.
- CI now builds the Web client and checks that the terminal's node-pty
  dependency loads, catching build and native dependency failures before release.

### Fixed

- Messages created within one clock tick now receive distinct IDs, avoiding
  message action and rendering mix-ups on Windows.
- A Claude reply started on its own no longer spins forever when a message
  sent meanwhile is folded into it, and Stop now stops such a reply. The folded
  answer appears once, under the message it answers.
- Compacting a conversation updates the context usage line right away, without
  waiting for the next reply.
- Backend installation allows node-pty's install scripts under npm 12; setup
  checks that the native terminal dependency loads instead of only checking its
  directory, with a rebuild fallback on Linux and macOS.
- File access restrictions now cover dot-suffixed copies of sensitive paths
  and resolved symlink destinations.
- Oversized directory downloads are refused as soon as the size scan exceeds
  the limit, without scanning the rest of the tree.
- CI syntax-checks every backend JavaScript file instead of only the first.

### Removed

- The deprecated agent command-line argument builder, superseded by live-session
  SDK and protocol settings, and the one-time scripts for renaming AgentDeck to
  Relay.

## 0.1.7 - 2026-10-02

### Added

- A Windows x64 backend release ZIP with Node.js, npm, locked production
  dependencies, and setup/service/credential command entry points. Agent CLIs
  are installed and authenticated separately on the host.
- Fenced code blocks in chat get syntax highlighting, a language label, and a
  copy button; inline code renders in the bundled monospace font instead of
  italics.
- The solo-chat composer pins the active agent's remaining Claude Code or Codex
  quota above the input, with a countdown to each window's reset. It refreshes
  when the agent changes and after each turn, at most once a minute per agent;
  tapping it opens the usage screen.
- A refresh button beside CLI agents in the drawer re-reads this device's
  workspace and reloads its sessions and conversation.

### Changed

- Agent replies in solo chat and Swarms are full-width panels headed by the
  agent's icon, name, and time, instead of 80%-wide bubbles. Execution steps
  render as a monospace timeline with the running step marked.
- The composer is full width on desktop and has separate + and send/stop
  buttons. + stays available during a turn, so model, effort, permission, and
  Fast mode can be changed at any time; clear and compact are disabled while a
  turn runs.
- The usage screen colours each quota by what remains (amber below 25%, red
  below 10%) and shows a countdown to each reset next to its reset time.
- The home page drops its repeated title, and the current machine card lines up
  with the other sections.
- One card style (lighter panel, hairline border, 12px corners) across the app,
  and shared status colours.
- Model, effort, permission, and Fast mode are now chosen per named session
  instead of per workdir/agent context. A new session starts from a copy of the
  current session's settings and is independent after that; existing sessions
  follow Main until their first change. Older clients that send no session id
  read and write Main's settings.

### Fixed

- Claude Code no longer answers "(claude produced no output)" after background
  subagents or monitors: a reply is matched to the message it answers, so the
  turns Claude runs on its own when background work finishes (or after a
  restart cut it off) can no longer end the user's turn early. A Claude process
  with background work still running is no longer closed as idle after 15
  minutes, which used to kill that work.
- Setting a new work path took effect only after the next event-stream
  heartbeat (up to 30 seconds), so the chat and drawer kept showing the previous
  workspace's conversation and sessions. Closing the event stream is now
  immediate, and the switch reloads at once.
- Selected text in your own chat bubble is now visible: the selection colour
  was the bubble's own fill colour.

## 0.1.6 - 2026-09-10

### Added

- SSH terminal key bar on Android and iOS with Ctrl, Shift, Esc, Tab, and the
  arrow keys a phone keyboard lacks. Ctrl and Shift latch for the next key,
  typed or tapped, then release, so Ctrl then `c` sends `^C`.

### Changed

- Remove the white exterior corners from the Relay icon and refresh Android,
  iOS, macOS, Web, and Windows icon assets.
- Expand the Chinese and English in-app getting-started and deployment guides
  with workspace, machine details, sessions, controls, and terminal workflows.

- A brand-new device now starts in `~/Relay` instead of `~/agent_deck`;
  `RELAY_DEFAULT_DIR` still overrides it.
- The chat header names the current workspace, with `Agent - Session` below it.
- The home page shows the current machine, the current workspace, up to three
  recent workspaces (from `GET /api/workdirs/recent`), and a Tutorial section,
  replacing recent swarms, agent sessions, and the Manage credentials shortcut.
- The drawer lists CLI agents above Swarm.
- Tapping the machine opens a Machine details page: Enter SSH and CLI agent
  status (both moved from Manage credentials), device tokens, then the backend
  status.
- File system: Set as work path is now the primary button, ahead of Upload file;
  swiping right on the file list goes up one folder.
- Usage query no longer opens on a full-screen spinner: the Claude Code and
  Codex cards show at once and each fills in as soon as its own quota answers
  (`GET /api/usage?source=claude|codex`), so a slow Codex probe no longer holds
  back Claude.

### Fixed

- Make workdir path assertions portable to Windows as well as Unix hosts.

- Codex authentication status now follows its app-server `account/read`
  contract on an explicit recheck, including managed ChatGPT, API-key, external
  token, and host-managed provider modes. Relay no longer treats the one-hour
  ID-token `exp` as a login deadline: managed ChatGPT credentials refresh
  automatically, and Codex shows no misleading expiry countdown. Transient
  verification failures also remain errors instead of being reported as a
  required login.

## 0.1.5 - 2026-08-19

### Removed

- Antigravity (`agy`) support. The CLI agent list is now Claude Code, Codex,
  OpenCode, and Hermes, and the usage screen reports Claude Code and Codex only.
  This drops the agy runner, BTW conversation cloning, model discovery, OAuth
  login, and the local language-server quota probe, along with
  `AGY_QUOTA_PROBE_TIMEOUT_MS`.
- The browser-only OAuth login mode (`authMode` / `requiresCode` on the login
  SSE stream), which existed solely for Antigravity. Every remaining OAuth agent
  now uses its own host-side login flow.
- BTW side conversations, for Claude Code and Codex alike. This drops the
  `/api/btw` routes, the side-scope session keys and their transcripts, the
  BTW button and dialog in the app, and the session-forking each agent needed
  to support them.
- The in-app OAuth login bridge for Claude Code and Codex. This drops the
  `/api/agent-auth/*` routes, the backend PTY that ran the CLI's own login
  command through `script -qfec`, and the login dialog in the app. Log in on
  the backend host, as OpenCode and Hermes already required.

### Added

- Swarm members can now summon each other. An `@mention` in a member's reply
  hands the floor to that teammate, so a round continues in waves instead of
  ending when the human's mentions are done; each wave snapshots the transcript
  again, so the newly summoned members see what was just said. Every member's
  prompt now lists its teammates and the `@name` that reaches each, because a
  member that does not know summoning works will never use it.
  `RELAY_SWARM_MAX_HOPS` bounds the agent-driven waves that follow one human
  message (default 3; 0 keeps summoning human-only), a member cannot summon
  itself, and a failed or cancelled turn summons no one. The transcript records
  which member summoned each reply.
- Credential expiry for Claude Code and Codex on the **Manage credentials**
  screen: the days left before the next login on the backend host, or the days
  since the credential expired. `/api/agents` reports it as
  `credentialExpiresAt`, read from the timestamps the two CLIs already store
  next to their tokens.

- The backend keeps Claude's five-hour quota window cycling with one minimal
  request whenever the window is idle, so its reset time is no longer reported
  as unknown after a lapse. The request can consume quota; set
  `ENABLE_CLAUDE_KEEPALIVE=false` to opt out.
- Linux service scripts (`start.sh`, `stop.sh`, `status.sh`, `uninstall.sh`)
  alongside the existing macOS and Windows sets.
- An MIT `LICENSE` and a GitHub Actions workflow running the analyzer and both
  test suites.
- Test coverage for the file API access policy, the device-token store, and
  quota schedules.

### Changed

- Reworked the English and Chinese READMEs into a visual product tour with
  Chromium screenshots captured against isolated demo data, a clearer system
  diagram, and a shorter path from project overview to backend setup.

- The composer's Model / Effort / Permission controls and the quota screens now
  open without waiting on the network. The option catalog describes the
  installed CLI, not the current workdir, so it is cached and the buttons render
  at their final size on the first frame instead of showing a spinner and then
  growing; returning from an option page adopts the selection it saved instead
  of refetching both the catalog and the settings. The usage and scheduler
  screens paint the last report immediately and refresh behind it.
- Backend option lookups no longer spawn processes on the hot path. Every
  `/api/agent-options`, `/api/agent-settings`, and agent turn re-located the CLI
  binary with a synchronous `command -v` subprocess and re-read
  `models-extra.json`, blocking the event loop (and so every SSE stream) for
  about 6 ms each, 12 ms for a settings read. Discovery now re-checks the binary
  at most once a minute, remembers hosts where a CLI is absent, and caches the
  extra-models file by mtime; a CLI update still busts the cache immediately.
  `describeAgent` went from 6.1 ms to 0.04 ms per call, `getSettings` from
  ~12 ms to 0.03 ms. `<cli> --version`, which ran on every model/effort page
  open, is cached the same way.
- Claude Code now runs as a persistent session instead of one process per turn.
  A chat keeps a single CLI process alive between messages, the way a terminal
  session does, so follow-up turns skip the cold start (roughly 3.1s to 1.5s in
  local measurement) and anything started in the background — watchers, servers,
  long-running tasks — is still running on the next turn instead of being killed
  the moment the turn ends. Cancelling a turn now interrupts it rather than
  killing the process, so the conversation survives a cancel.

  Live processes cost about 300 MB each, so an idle chat's process is closed
  after `RELAY_CLAUDE_IDLE_MS` (default 15 minutes) and at most
  `RELAY_CLAUDE_MAX_LIVE` (default 3) exist at once; a chat whose process was
  closed resumes into the same conversation on its next turn. `RELAY_CLAUDE_BIN`
  overrides which `claude` binary is driven.
- OpenCode, Hermes and Codex now run as persistent sessions too, over their
  stdio JSON-RPC servers — `acp` for the first two (Agent Client Protocol),
  `app-server` for Codex — with the same gains: follow-up turns skip the cold
  start (3.9s to 1.4s for opencode, 5.2s to 1.2s for hermes, 3.7s to 1.4s for
  codex in local measurement), and cancelling interrupts the turn instead of
  killing the conversation. Replies now stream token by token for opencode and
  hermes as well — the old opencode path could only stream whole JSON lines and
  hermes could not stream at all. OpenCode and Hermes apply settings over ACP;
  Codex applies most settings per turn, while a sandbox change reopens and
  resumes the thread without respawning the shared app-server process. No agent
  runs one process per turn any more.

  Unlike Claude, one process per agent hosts *every* chat for it, because these
  protocols give each session its own work tree. That pays the CLI's startup
  cost (~360 MB for opencode, ~90 MB for hermes) once instead of once per chat.
  Idle sessions are closed after `RELAY_AGENT_IDLE_MS` (default 15 minutes), at
  most `RELAY_AGENT_MAX_SESSIONS` (default 4) are live per agent, and the process
  exits with its last session; a chat whose session was closed reloads into the
  same conversation on its next turn.

  Approval prompts now reach Relay directly. Until there is an approval UI, the
  "Bypass" / "Auto-approve (yolo)" tiers approve them and the "Ask" / "Cautious"
  tiers refuse — deterministic, where the old non-interactive runs could stall.

  Background work started by a turn now outlives it for Claude, OpenCode and
  Hermes. Codex is the exception: its sandbox kills the process group of each
  command as that command returns, so background work there survives only if it
  detaches into its own session (`setsid`).
- Deleting or clearing a chat session now removes Relay history and its stored
  resume id, then requests CLI-side transcript deletion for all four agents.
  External CLI deletion remains best effort.
- `server/.env.example` documents the remaining supported settings, including
  the state-file overrides and the keepalive retry interval.
- The denylist that protects `tokens.json` now follows `RELAY_TOKENS_FILE`
  instead of assuming the default location.
- Documented that the credential generator also accepts a passphrase from
  `--passphrase` or `RELAY_CREDENTIAL_PASSPHRASE`.

### Fixed

- Chat-history search now jumps to the matched message reliably and highlights
  the search term after the destination conversation loads.

## 0.1.4 - 2026-07-13

### Added

- A resumable SSH terminal for mobile, Web, and desktop under **Manage
  credentials**, with one PTY per device credential, Light/Dark colors, and
  short-lived single-use WebSocket tickets.
- A Fast mode switch in the solo-chat composer for Claude Code and Codex. The
  setting defaults off and is shared by every named session in the same
  workdir/agent context.

### Changed

- Bundled a terminal monospace font for the Web SSH terminal so Chromium does
  not render excessive horizontal spacing between characters.
- Codex model and reasoning-effort choices now come from the installed CLI's
  structured catalog, including model-specific supported effort levels and
  defaults. Updating the CLI refreshes both choices without a Relay release.
- Consolidated contributor, deployment, and platform documentation around the
  current codebase; removed completed task specs, broken memory notes, duplicate
  platform pages, and roadmap-as-changelog copies.

### Fixed

- Removed false Codex model ids produced by binary string scanning and repaired
  stale or unsupported model/effort selections in solo chats and Swarms.
- CLI update failures are no longer reported as "Already up to date."
- Repaired the Linux setup entry after the one-command installer moved under
  `scripts/`.

## 0.1.3 - 2026-06-27

### Added

- First-run **Deploy backend** guide in the app, with Linux, macOS, and Windows
  setup commands and the same credential-import flow as the README.
- Background turn tracking for single-agent sessions, so long-running turns can
  continue while the user moves between sessions.
- Running-session indicators in the CLI agent drawer.
- Installed/authenticated/usable status for all five agents, selection gating,
  and in-app OAuth flows for Claude Code, Codex, and Antigravity on compatible
  backend hosts.
- More public-facing README structure, a dedicated security model, and release
  preparation documentation.

### Changed

- New-session creation no longer blocks just because another session is running.
- Credential import screens now surface scan, upload, and paste flows more
  clearly across mobile, Web, and desktop.
- Flutter and backend package metadata are bumped for the 0.1.3 release.

### Fixed

- Several chat/session state edges around switching sessions while work is still
  in progress.
- Documentation drift around production deployment and current version naming.

## 0.1.2 - 2026-06-20

- Added app screenshots and a more complete README.
- Added native agent icons and improved chat composer controls.
- Documented desktop build requirements and production deployment notes in the
  handbook.

## 0.1.0 - 2026-06-11

- First public baseline after the Relay rename.
- Hardened backend integrity, credential handling, route structure, and frontend
  state handling.
