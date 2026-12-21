# Deployment

Use stdio for local desktop clients. Use Streamable HTTP for hosted single-identity services, or team mode for a shared service where every caller authenticates separately.

## Docker Usage

### Prerequisites

1. **Authenticate locally first** - Docker containers cannot open browsers for OAuth:
   ```bash
   # Using npx
   npx -y @piotr-agier/google-drive-mcp auth

   # Or using local installation
   npm run auth
   ```

2. **Verify token location**:
   ```bash
   ls -la ~/.config/google-drive-mcp/tokens.json
   ```

### Building the Docker Image

The Dockerfile compiles the TypeScript sources inside the image, so no local
Node.js build is needed:

```bash
docker build -t google-drive-mcp .
```

The image is built from `src/`. A `dist/` directory built on the host is ignored.

### Running the Docker Container

The `scripts/docker-mcp.sh` wrapper manages the container lifecycle — it creates, reuses, and replaces containers automatically. MCP clients invoke this script directly (see configuration below).

To verify the image works after a rebuild:

```bash
docker run --rm google-drive-mcp --help
```

### Docker Configuration for Claude Desktop

#### Option A: Reusable container (recommended)

Uses a wrapper script that keeps a single named container running and reuses it across client restarts — faster startup and no container churn:

```json
{
  "mcpServers": {
    "google-drive": {
      "command": "/path/to/google-drive-mcp/scripts/docker-mcp.sh",
      "env": {
        "GOOGLE_DRIVE_OAUTH_CREDENTIALS": "$HOME/gcp-oauth.keys.json",
        "GOOGLE_DRIVE_MCP_TOKEN_PATH": "$HOME/.config/google-drive-mcp/tokens.json"
      }
    }
  }
}
```

The script will:
- Create the container on first run
- Reuse the existing container on subsequent runs
- Automatically restart it if it was stopped
- Replace the container when the image has been rebuilt

**Note:** The container stays running in the background until explicitly stopped.
To stop it: `docker stop google-drive-mcp`

#### Option B: Fresh container each time

Creates and removes a new container on every client restart:

```json
{
  "mcpServers": {
    "google-drive": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "-v",
        "/path/to/gcp-oauth.keys.json:/config/gcp-oauth.keys.json:ro",
        "-v",
        "/Users/yourname/.config/google-drive-mcp/tokens.json:/config/tokens.json",
        "google-drive-mcp"
      ]
    }
  }
}
```

**Docker-specific notes:**
- Uses `-i` for interactive mode (required for MCP stdio communication)
- Uses `--rm` to automatically remove the container after exit
- No port mapping needed (MCP uses stdio, not HTTP)
- Environment variables are set in the Dockerfile

## Streamable HTTP Transport

By default the server uses stdio transport (for local MCP clients like Claude Desktop). You can also run it as an HTTP server using the Streamable HTTP transport, which enables remote/hosted deployments and shared gateways.

### Starting in HTTP mode

```bash
google-drive-mcp start --transport http --port 3100 --host 127.0.0.1
```

Or with environment variables:

```bash
MCP_TRANSPORT=http MCP_HTTP_PORT=3100 MCP_HTTP_HOST=127.0.0.1 google-drive-mcp start
```

CLI flags take priority over environment variables.

| CLI Flag | Env Var | Default | Description |
|----------|---------|---------|-------------|
| `--transport` | `MCP_TRANSPORT` | `stdio` | `stdio` or `http` |
| `--port` | `MCP_HTTP_PORT` | `3100` | HTTP listen port |
| `--host` | `MCP_HTTP_HOST` | `127.0.0.1` | HTTP bind address |

The HTTP endpoint is `POST /mcp` for JSON-RPC requests, `GET /mcp` for SSE streaming, and `DELETE /mcp` to close a session. After the initial `initialize` request, all subsequent requests must include the `mcp-session-id` header returned in the initialize response. A session is evicted after 30 idle minutes; a request that then presents its id receives HTTP 404 with JSON-RPC error `-32001` (`Session not found`), which tells the client to start a new session with `initialize`. Omitting the header where one is required is a 400.

When binding to `127.0.0.1` (default), DNS rebinding protection is automatically enabled. For remote deployments (`0.0.0.0`), prefer [Team Mode](#team-mode-multi-user-http-deployments), which authenticates every request with per-user OAuth; a single-identity remote deployment (service account or external token) must sit behind a reverse proxy with TLS and its own access control. **Without authentication and TLS, anyone who can reach the port gets full access to the configured Google Drive account.**

### Hosted single-identity deployments

A service account or external token served over HTTP to people other than the machine's owner is a hosted deployment, even though every caller shares one Google identity. Start it with `--no-host-files` (`GOOGLE_DRIVE_MCP_DISABLE_HOST_FILES=1`):

```bash
google-drive-mcp start --transport http --host 0.0.0.0 --port 3100 --no-host-files
```

Six tools take a path on the server's own disk (see [Paths on the server](tools.md#paths-on-the-server)). On a personal install that disk is the caller's. On a hosted one it is yours, and without the switch **every caller can read any file the server process can read**, by uploading it to the shared Drive: the service-account key named by `GOOGLE_APPLICATION_CREDENTIALS`, the process environment, anything else on the host. That turns access through your proxy into a credential that outlives it. `downloadFile` writes to the same disk. With the switch set, `uploadPdfWithSplit`, `downloadFile`, `insertLocalImage` and `insertSlidesLocalImage` are not listed and are refused, and `uploadFile` and `replaceSlideImage` are offered without their path argument; callers send content as `contentBase64` and images by URL.

The switch is off by default because the server cannot tell a hosted deployment from a personal one: a personal Docker install binds `0.0.0.0` as well, and there the mounted paths are the owner's own files. An HTTP server started on a non-loopback address without the switch prints a note saying so. [Team mode](#team-mode-multi-user-http-deployments) needs no switch: it never offers these paths.

### MCP client configuration (HTTP)

```json
{
  "mcpServers": {
    "google-drive": {
      "url": "http://localhost:3100/mcp"
    }
  }
}
```

## Team Mode (multi-user HTTP deployments)

The default HTTP transport serves one identity to every caller. Team mode turns the server into a shared, multi-user service: it becomes an [MCP-spec OAuth 2.1 authorization server](https://modelcontextprotocol.io/specification/draft/basic/authorization), each team member signs in with their own Google account, and **every tool call runs as the caller**. This is the mode to use when exposing the server to a team through claude.ai's custom-connector flow (or any MCP client that speaks the OAuth authorization flow).

How it works (two-hop OAuth): the MCP client registers itself via Dynamic Client Registration and sends the user to this server's `/authorize`; the server forwards them to Google's consent screen; on return it stores the user's Google refresh token (keyed by their stable Google account id) and issues its own opaque bearer tokens to the MCP client. Every `/mcp` request must carry such a bearer, and the identity it proves is the identity all tools act as.

### Setup

1. **Create a "Web application" OAuth client** in [Google Cloud Console](https://console.cloud.google.com/) (APIs & Services → Credentials). Team mode cannot use a Desktop client — Google restricts those to loopback redirect URIs.
2. **Add the redirect URI** `https://<your-server>/oauth/google/callback` to the client (the exact URI is printed at startup).
3. **Provide the credentials** either as a `gcp-oauth.keys.json` with a `web` section, or via `GOOGLE_DRIVE_MCP_CLIENT_ID` / `GOOGLE_DRIVE_MCP_CLIENT_SECRET` (convenient with a secret manager).
4. **Start the server**:

```bash
google-drive-mcp start --transport http --host 0.0.0.0 --port 3100 \
  --team --issuer-url https://drive-mcp.example.com
```

5. **Connect from claude.ai**: add a custom connector pointing at `https://drive-mcp.example.com/mcp`. Each member is sent through the Google consent screen on connect and acts as themselves afterwards.

### Team mode configuration

| Env Var | CLI Flag | Default | Description |
|---------|----------|---------|-------------|
| `MCP_TEAM_MODE` | `--team` | off | Enable team mode (requires `--transport http`) |
| `MCP_TEAM_ISSUER_URL` | `--issuer-url` | — | Public https URL of this server (required; http allowed only for localhost) |
| `MCP_TEAM_ALLOWED_DOMAINS` | — | any Google account | Comma-separated Workspace domains allowed to sign in. Enforced on Google's `hd` claim, so consumer Gmail accounts are rejected when set |
| `MCP_TEAM_ALLOWED_REDIRECT_URIS` | — | open | Allowlist for client-registration redirect URIs. For claude.ai-only teams set `https://claude.ai/api/mcp/auth_callback` |
| `MCP_TEAM_TOKEN_TTL` | — | `3600` | Access-token lifetime in seconds (60–86400) |
| `MCP_TEAM_STORE` | — | `file` | `file` or `memory`. The file store survives restarts; the memory store forces re-consent on every restart |
| `MCP_TEAM_STORE_PATH` | — | `<config dir>/team-store.json` | Location of the persistent store |
| `MCP_TEAM_STORE_KEY` | — | unset (cleartext) | **Recommended.** Encrypts members' Google tokens in the file store: a random 32-byte key as base64 or hex. See [Encrypting the token store](#encrypting-the-token-store) |
| `MCP_TEAM_STORE_PREVIOUS_KEY` | — | unset | The key being replaced, set only while changing `MCP_TEAM_STORE_KEY` |
| `MCP_TRUST_PROXY` | — | unset | **Recommended whenever the server is behind a reverse proxy** (Cloud Run/nginx/tunnel): trusted hop count (`1` for a single proxy). Without it, per-user rate limiting collapses to one shared bucket and the proxy's `X-Forwarded-For` header makes the rate limiter log an `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` error |
| `MCP_HTTP_ALLOWED_HOSTS` | — | issuer hostname | Extra allowed `Host` header values |

Team mode is mutually exclusive with service-account and external-token modes, never reads or writes `tokens.json`, and disables `manage_accounts`, the per-tool `account` parameter, and the `gdrive:///` resources capability — identity always comes from the bearer token. Google scopes follow `GOOGLE_DRIVE_MCP_SCOPES` as usual; each user's tool access is additionally gated by the scopes they actually granted at their own consent screen.

Team mode also never reads or writes a file on the server's own disk on a member's behalf: that disk belongs to the deployment, not to the member. `uploadPdfWithSplit`, `downloadFile`, `insertLocalImage` and `insertSlidesLocalImage` are not offered, and `uploadFile` and `replaceSlideImage` are offered without their server-path argument (`localPath`, `localImagePath`). Members upload by sending the content as `contentBase64` to `uploadFile`, and insert images by URL. See [Paths on the server](tools.md#paths-on-the-server).

### Encrypting the token store

Without a key, `team-store.json` holds every member's Google refresh token in cleartext, so a copied file, a leaked backup or a volume snapshot gives access to all of their accounts. With `MCP_TEAM_STORE_KEY` set, the server encrypts the Google tokens (AES-256-GCM), and the file is of no use for that without the key.

Generate a key and pass it to the server from your secret manager. Keep it apart from the store: a key on the same volume, or in the same backup, protects nothing.

```bash
openssl rand -base64 32
```

- **Existing stores are taken over.** Stop the server, set the key and start it again. The store is encrypted during startup and nobody has to sign in again. Copies made before that still hold the tokens in cleartext, so delete old backups and snapshots, and any `team-store.json.corrupt-*` or `team-store.json.tmp.*` file next to the store. If such a copy may already have leaked, encrypting the store does not help: have members revoke the app and reconnect.
- **Upgrade first, then set the key.** Some platforms start the new instance before the old one has stopped (Cloud Run does on every deploy). If that deploy both upgrades from 2.15.0 or older and sets the key, the old instance overwrites the encrypted store with its cleartext copy on its next write, and sign-ins made in between are lost. Deploy the new release without a key, wait until no older instance is running, then set the key in a second deploy. An instance of this release without the key refuses to write to an encrypted store, so that second deploy is safe.
- **A missing or wrong key stops the server from starting**, and the store is left as it is. The message shows the id of the key the store needs; the id is a fingerprint and does not reveal the key.
- **Keep a copy of the key.** If it is lost, the tokens cannot be recovered: delete the store, and every member signs in again.
- **An encrypted store cannot be turned back into a cleartext one.** Removing the key stops the server from starting, like a wrong key. To run without encryption again, delete the store, and every member signs in again.
- **To change the key**, set `MCP_TEAM_STORE_PREVIOUS_KEY` to the old key and `MCP_TEAM_STORE_KEY` to the new one, then restart. The store is re-encrypted during startup, the log says so, and `MCP_TEAM_STORE_PREVIOUS_KEY` can be removed. Copies made earlier still open with the old key.
- **Going back to a release without encryption** (2.15.0 or older) does not work with an encrypted store. That release sets the file aside as `team-store.json.corrupt-*` and starts empty. To undo it, stop the server, put the file back and start the newer release with the key.

Only the Google refresh and access tokens are encrypted. Member email addresses, registered clients (their client secrets included) and the hashes of MCP tokens stay readable. The encryption also does not protect against someone who can read the server's environment or memory, or who can write to the store file.

### Security notes

- **`team-store.json` is the deployment's most sensitive file.** It holds every member's Google refresh token, in cleartext unless you [set a key](#encrypting-the-token-store), plus registered clients; MCP tokens are stored only as SHA-256 hashes. It is written with mode `0600` — protect the volume accordingly, with or without a key.
- **TLS is required.** Run behind a reverse proxy that terminates https for the issuer URL; the issuer must be https (enforced at startup, localhost excepted for development). When you do, set `MCP_TRUST_PROXY` to the number of proxy hops (`1` for a single proxy) so per-user rate limiting and client-IP handling stay correct — the server logs a startup warning if it is left unset with a non-localhost issuer.
- **Every authorization shows a Google consent screen** (`prompt=consent`). This is deliberate: with one Google client serving dynamically registered MCP clients, silent re-consent would let a malicious registered client mint tokens for anyone who clicks a link.
- **Tokens are issued for this server only.** A client may name the server it wants a token for (the RFC 8707 `resource` parameter). The server accepts its own issuer URL and any path on it, on the issuer's scheme and port, with the host being the issuer's or one listed in `MCP_HTTP_ALLOWED_HOSTS`. Any other resource is refused with `invalid_target` before the Google consent screen, and a token bound to another resource gets 401 on `/mcp`. A client that sends no resource is unaffected. Changing the issuer URL therefore signs out every member whose client bound its token to the old one.
- **Single process assumption.** In-flight sign-ins and authorization codes live in memory, and the file store serializes writes per process — run exactly one instance (e.g. Cloud Run `--max-instances=1`). On platforms with ephemeral filesystems, mount a volume for `MCP_TEAM_STORE_PATH` or members re-consent after every redeploy.
- **Revocation**: a user can disconnect the connector client-side, revoke the app at [Google Account Permissions](https://myaccount.google.com/permissions) (the server detects the dead grant, drops that user's tokens, and forces a fresh sign-in), or an operator can delete the user's entry from `team-store.json`.

