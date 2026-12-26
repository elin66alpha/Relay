# Security

Relay is a self-hosted control surface for CLI coding agents. It protects the
connection to its own API and limits what its file endpoints expose, but it is
not a sandbox for the agents it launches.

## Trust boundary

Relay has two parts:

- a Flutter client for mobile, Web, and desktop;
- a Node.js backend on a machine you control, running with that machine user's
  filesystem and process permissions.

There is no Relay-hosted account or control plane. The client connects only to
the backend URL in an imported credential, with one exception: Settings → Check
for updates, when tapped, reads the latest release version from GitHub's public
API (`api.github.com`). That request carries no Relay data, but GitHub sees the
device's IP address. Prompts, files, agent output, and CLI credentials stay
between your devices, backend host, and the CLI providers you already use.

## Credentials and device tokens

The credential generator creates a `relay.credentials.v1` QR/JSON envelope with
the machine id/name, backend URL, and one bearer token. The envelope uses
PBKDF2-HMAC-SHA256 with 600,000 iterations plus AES-256-GCM with a random salt
and nonce. A passphrase entered at the interactive prompt is not saved by the
generator. `--passphrase` and `RELAY_CREDENTIAL_PASSPHRASE` exist for unattended
setup and should be avoided otherwise: the flag is visible in process listings
and can persist in shell history, while the environment variable is visible to
the process and can persist in `.env` or another launcher configuration.

The backend stores bearer-token records and metadata in `server/tokens.json`.
That file is a secret and is written owner-only. Native
clients store imported credentials through platform secure storage. Web storage
inherits the security of the browser profile and origin; use a trusted device
and private profile for sensitive backends.

Recommended practice:

- generate a separate credential for every device;
- treat generated QR/JSON files as secrets even though they are encrypted;
- revoke and delete a token when a device is lost or retired;
- regenerate credentials after changing `PUBLIC_BASE_URL`;
- never commit `.env`, tokens, credential exports, push keys, history, sessions,
  agent settings, groups, CLI login state, or FCM service-account files.

Generating a new credential deletes old QR/JSON export files, but it does not
revoke previously issued device tokens. The app's **Machine details** page lists
token ids, device metadata, and last-use time so each old token can be revoked
and then deleted deliberately.

## Swarm members on other machines

A Swarm member can run on another Relay backend (B) that the app holds a
credential for in Settings → Machine credentials. B is unchanged: the backend running the
Swarm (A) calls B's ordinary API as the app would. To do that, the app puts B's
`baseUrl` and bearer token in the body of each Swarm request that reaches B's
members (create, members, chat, clear, delete), over the same authenticated
connection the app already uses for A.

- A keeps B's token in memory only for that one request. It is not written to
  `groups.json`, history, settings or logs, and it is not sent back in any
  response, SSE event or error message; `server/test/group-peer.test.js`
  checks this. `groups.json` records only B's name, `baseUrl`, and the member's
  workdir and dedicated session id on B.
- Whoever controls A can use that token while the request runs, and the token
  is B's full device token: driving a member on B means acting with every
  permission that agent and its permission tier have on B, plus everything
  else the token allows (file API, terminal). Link machines only to a backend
  you trust as much as the device holding the credential.
- Only a device that holds B's credential can run B's members. A device or
  `relay-mcp` without it gets `PEER_NOT_LINKED` for those members.
- A uses B's credential over the `baseUrl` stored in it, so the same rules as
  any client apply: use `https://` for anything outside a trusted network.

## API protections

Every HTTP `/api/*` endpoint requires `Authorization: Bearer <token>`. Until at
least one token exists, protected routes fail with `TOKEN_NOT_CONFIGURED` rather
than running unauthenticated. The terminal WebSocket upgrade redeems the
single-use ticket described below instead of accepting a bearer token in its
URL.

Implemented controls include:

- timing-safe comparison of hashed candidate and stored active-token values;
- device id/name and last-use metadata without exposing token values;
- token revocation and deletion;
- a 600-request/minute/IP limit for ordinary API requests;
- a separate 15-failed-auth-attempt/minute/IP limit;
- streaming chat/SSE and file-transfer routes excluded from the general
  request counter while still requiring authentication;
- `trust proxy` restricted to loopback so a direct client cannot spoof
  `X-Forwarded-For`;
- a startup warning when a routable public URL uses plaintext HTTP.

Relay never logs a CLI agent in. Every agent's credential is created on the
backend host with that CLI's own login flow or provider configuration.
`server/lib/agent-status.js` reads authentication state only; Relay reports no
login deadline, because every supported CLI refreshes its own short-lived
tokens. `server/lib/usage.js` reads Claude Code and Cursor tokens for quota
queries and can refresh an expired Claude Code access token. It asks the shared
Codex app-server for the active workspace's limits. Only the Codex keepalive
and the fallback for older CLIs read Codex's file login. Codex itself handles
credential refresh and writes. Tokens may reach the provider's OAuth and API
endpoints. Relay never returns them or the account ID to a device.

Codex workspace switching is limited to the current ChatGPT login and disables
browser sign-in. Relay presents numbered labels. The private
`server/codex-workspaces.json` file associates fingerprints with random Relay
ids. Every authorized device can change the host's active space while Codex is
idle. Separate solo histories prevent accidental continuation across spaces.
Devices still share the host's project files, terminal and Swarm history.

Quota reads run no model, but the keepalives are not passive. When a
five-hour window is idle, the enabled-by-default Claude keepalive sends a
one-output-token request and the Codex keepalive sends one minimal Responses
request. Either request can consume provider quota; disable them with
`ENABLE_CLAUDE_KEEPALIVE=false` and `ENABLE_CODEX_KEEPALIVE=false` if that
tradeoff is unwanted.

## SSH terminal

The **Enter SSH** surface is a remote interactive login shell backed by a PTY;
it does not connect to or expose the host's SSH daemon. The shell runs as the
same OS user as the Relay backend and starts in that user's home directory.

Creating a terminal connection first requires the normal bearer token over an
authenticated HTTP request. The backend returns a random ticket that expires
after 30 seconds and can be redeemed only once through the WebSocket endpoint.
The bearer token is never placed in the WebSocket URL. Each device-token record
owns at most one terminal: a newer attachment replaces an older window, while a
detached shell is retained for 12 hours by default so the client can resume it.
Revoking the owning device token closes its attached socket and PTY; token-file
changes made by the credential CLI are detected by the terminal heartbeat.
Terminal replay output is bounded and held in process memory only; Relay does
not write terminal transcripts to disk. Client-only rendering choices such as
Light/Dark colors and terminal font spacing do not change this authorization or
process boundary.

This shell is intentionally more powerful than the file API. It is **not**
restricted by `RELAY_FS_ROOTS` or the sensitive-path denylist and can read,
write, and execute anything available to the backend OS user. Possession of a
valid device token therefore permits arbitrary command execution as that user.
Use a dedicated non-root account, revoke lost-device tokens immediately, and do
not expose Relay without TLS.

## Browser

**Drawer → Browser** runs a headless Chrome, Chromium, or Edge on the backend
host as the backend OS user. It is authorized exactly like the terminal: a
bearer-authenticated request returns a random ticket that expires after 30
seconds and is redeemed once at `/api/browser/connect`; revoking the device
token closes the browser. Relay drives the browser over
`--remote-debugging-pipe`, so it opens no DevTools port that other local users
or processes could connect to.

The address bar opens only loopback addresses, but pages may navigate
anywhere the host can reach, so the browser adds no capability beyond the
terminal: anyone with a valid device token can already run commands as that
user. Each browser uses a fresh temporary profile under the system temporary
directory, deleted when the browser closes; cookies and storage from pages do
not persist and are not written under `server/`.

## File API protections

By default, the file browser accepts absolute paths anywhere the backend user
can access. It always rejects these current sensitive locations:

- `server/tokens.json`, `server/.env`, and `server/credentials/`;
- `server/push-subscriptions.json` and `server/fcm-tokens.json`;
- the FCM service-account key (`FCM_SERVICE_ACCOUNT_FILE`, and
  `server/fcm-service-account.json`);
- `~/.ssh`;
- Claude Code's `.credentials.json`, Codex's `auth.json`, and Cursor's
  `auth.json` (`~/.config/cursor/` on Linux);
- Antigravity's `~/.gemini/antigravity-cli/antigravity-oauth-token`;
- `server/cursor-config/`, Relay's own Cursor config and session transcripts.

The same policy applies to listing, upload, download, and siblings whose names
start with a sensitive basename followed by a dot, including `.tmp`, `.bak`, and
`.old` copies. A directory download is also rejected when its tree would contain
a denied path. Both the requested path and its resolved symlink destination
must satisfy the denylist and `RELAY_FS_ROOTS` allowlist.

This list is intentionally precise, not a promise to detect every secret. It
does not automatically cover arbitrary OpenCode, Hermes, provider, or
service-account files. Set `RELAY_FS_ROOTS` to a comma-separated allowlist of
absolute directories and run Relay as a restricted OS user. The allowlist
limits the file API only; it does not change what a launched CLI can access.

Uploads stream to a temporary file and default to 100 MB. Downloads default to
300 MB. Configure smaller proxy and Relay limits when the deployment does not
need those sizes. Unix directory downloads invoke the host's `zip` command;
Windows uses PowerShell `Compress-Archive`.

## Updates

`POST /api/backend-update` takes no input: it always installs the latest
GitHub release of this repository over the running installation and restarts
the backend. On Linux and macOS it runs the installed `scripts/install/unix/update.sh`, which
verifies the bundle against the release's `SHA256SUMS`; on Windows `update.ps1`
does the same check. Both run as the backend's OS user. Any device token can
start it, which grants nothing new, since a token already has a terminal with
that user's permissions. A backend running from a git checkout refuses.

The app downloads its own update from the same release over HTTPS. Android
installs it through the system package installer, which rejects an APK signed
with a different certificate than the installed app; the desktop builds are
not signed, so their integrity rests on GitHub's HTTPS download.

## Android APK signing

Official Android APKs from 0.1.8 on are signed with the Relay release key,
certificate SHA-256
`3e4dea3f6cd50fd30b25a168ba9eb2c14a14ecb8f786ffcb4e3c1836275a720f`. Check a
downloaded APK with `apksigner verify --print-certs`; one signed by another
certificate is not an official build. Releases up to 0.1.7 were signed with a
debug certificate. The keystore and `app/shell/android/key.properties` stay
outside version control. The release workflow reads the keystore and its
passwords from the repository's GitHub Actions Secrets, writes them to the
runner only for the build, and refuses an APK whose certificate differs from the
one above.

## Production requirements

For a backend reachable beyond localhost:

- terminate TLS with a named Cloudflare Tunnel or a reverse proxy;
- bind Relay to `127.0.0.1` when the proxy/tunnel runs on the same host;
- set `PUBLIC_BASE_URL` to the exact HTTPS URL imported by clients;
- run the backend as a non-root user with access only to intended workdirs;
- configure `RELAY_FS_ROOTS`;
- keep the backend port private and forward only the TLS endpoint;
- disable proxy buffering for SSE/chat routes and set timeouts above the maximum
  agent turn duration;
- forward WebSocket upgrades for `/api/terminal/connect` and
  `/api/browser/connect` and use an idle timeout suitable for interactive
  shells;
- protect backend backups, because history and session files contain raw
  unredacted conversation content.

See the [production checklist](handbook.md#production-deployment).

In the installer’s Tailscale mode, the backend listens only on its tailnet IPv4.
Native clients can use HTTP over the encrypted tailnet. Relay Web requires a
trusted HTTPS origin for browser credential storage. Its reverse proxy must
forward to the bound tailnet IP and backend port.

## What Relay does not do

- It does not sandbox Claude Code, Codex, OpenCode, or Hermes.
- It does not ask before an agent acts. Claude Code starts on its Bypass tier,
  which skips every permission check, so a new chat can run any command as the
  backend user. Pick Auto, Auto-accept edits or Plan only for a session that
  should do less. An isolated install offers neither Bypass nor Auto.
- It cannot stop an enabled fast mode, Ultracode or high-permission agent from consuming
  provider quota or changing files within its effective access.
- It cannot protect an already compromised backend host or browser profile.
- It cannot make a public plaintext HTTP connection safe.
- A valid device token permits an interactive shell and remains powerful until
  it is revoked.

## Reporting issues

Do not publish a vulnerability that exposes tokens, credentials, private files,
or remote-execution paths before a fix is available. Contact the maintainer
privately, then coordinate a public advisory or issue after remediation.
