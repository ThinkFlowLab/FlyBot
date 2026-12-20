# DS Bot phone link

The Noise IK end-to-end encrypted link between DS Bot's mobile/browser clients and your computer, plus the Relay Server between them.

Design: [docs/plans/2026-10-24-mobile-app.md](../docs/plans/2026-10-24-mobile-app.md) · [remote transports](../docs/plans/2026-12-05-remote-transports.md).

- `src/`: shared protocol & transport library (`RelayTransport`, `SecureTransport`, `RpcClient`, `HostLink`, `DirectHost`, `DeviceRegistry`).
- `server/`: zero-knowledge Relay Server that forwards encrypted frames without reading them.

Both ends keep an X25519 identity key (device ID is derived from the key). The computer displays its public key and a one-time pairing code as a QR code; the client sends the pairing code inside the encrypted handshake so the Relay Server never sees it.

## Run

Requires Node `24`.

```sh
npm ci
npm run typecheck
npm test
PORT=8787 DSBOT_LINK_DATA=./data/devices.json npm run server
```

The Relay Server speaks plain `ws://` / `http://`; place it behind a TLS proxy and configure `wss://` in **Settings → Connect → Phone** (default `wss://relay.dsbot.app/v1/link`).

### Endpoints

- `GET /healthz` — liveness probe
- `GET /v1/auth-info` — advertises Relay auth mode and configured issuer
- `WS /v1/link` — encrypted host/client WebSocket relay endpoint
- `GET /web/*` — optional static browser remote app (when `DSBOT_LINK_WEB_DIR` is set)

For browser remote, run `npm ci && npm run export:web` in `mobile/` and set `DSBOT_LINK_WEB_DIR` to the absolute `mobile/dist` path. Browser clients execute the Relay Server's page as well as using the encrypted transport: only use a trusted Server over HTTPS/WSS outside localhost.

## Configuration

All environment variables are optional:

| Variable | Default | Purpose |
|---|---|---|
| `HOST`, `PORT` | `0.0.0.0`, `8787` | Listen address and TCP port |
| `DSBOT_LINK_SOCKET_PATH` | none | POSIX Unix domain socket path (replaces `HOST`/`PORT` behind a local TLS proxy; pair with `DSBOT_LINK_TRUST_PROXY=1`) |
| `DSBOT_LINK_SOCKET_MODE` | `0660` | Octal permission mode applied to `DSBOT_LINK_SOCKET_PATH` |
| `DSBOT_LINK_DATA` | none (in-memory) | File path for persisted known devices |
| `DSBOT_LINK_WEB_DIR` | none (disabled) | Built `mobile/dist` directory served at `/web/` with `index.html` SPA fallback |
| `DSBOT_LINK_TRUST_PROXY` | off | `1`: read client IP from the last `X-Forwarded-For` entry (enable only behind a trusted proxy) |
| `DSBOT_LINK_MAX_SOCKETS` | `1024` | Max total open sockets |
| `DSBOT_LINK_MAX_LINKS` | `1024` | Max total paired links |
| `DSBOT_LINK_MAX_SOCKETS_PER_ADDRESS` | `256` | Max open sockets per client IP |
| `DSBOT_LINK_MAX_NEW_DEVICES_PER_HOUR` | `20` | Max new device registrations per IP per hour |
| `DSBOT_LINK_MAX_MB_PER_HOUR` | `512` | Max relayed MiB per IP per hour |
| `DSBOT_LINK_MAX_BUFFERED_MB` | `64` | Global cap on buffered outbound relay bytes (MiB) |
| `DSBOT_LINK_MAX_PENDING_LINKS_PER_HOST` | `32` | Max concurrent pending client link requests per host |
| `DSBOT_LINK_MAX_CONNECT_REQUESTS_PER_HOST_PER_SECOND` | `8` | Sustained connect-request rate limit per host |
| `DSBOT_LINK_CONNECT_REQUEST_BURST_PER_HOST` | `32` | Burst allowance for connect requests per host |
| `DSBOT_LINK_CLIENT_IDLE_TIMEOUT_MS` | `15000` | Idle disconnect timeout (ms) for unlinked client sockets |
| `DSBOT_LINK_DEVICE_TTL_DAYS` | none | Expire devices unseen for this many days |
| `DSBOT_LINK_AUTH_MODE` | `off` | Cloud account auth gate: `off` (anonymous, default for self-hosting), `optional`, or `required` |
| `DSBOT_LINK_AUTH_ISSUER` | none | Expected JWT `iss` (e.g. `https://auth.dsbot.app`); advertised via `/v1/auth-info` and allowed in `/web/` CSP `connect-src` |
| `DSBOT_LINK_AUTH_AUDIENCE` | `dsbot-cloud` | Expected JWT `aud` claim |
| `DSBOT_LINK_AUTH_JWKS_URL` | `<issuer>/.well-known/jwks.json` | Override JWKS endpoint for Ed25519 signature verification |
| `DSBOT_LINK_AUTH_PUBLIC_KEY` | none | Static Ed25519 public key (JWK JSON, JWKS JSON, or PEM) |
