import { parseAuthMode } from './auth.ts'
import { startRelayServer } from './server.ts'

const env = process.env
const number = (name: string): number | undefined => {
  if (env[name] === undefined || env[name] === '') return undefined
  const parsed = Number(env[name])
  return Number.isFinite(parsed) ? parsed : undefined
}
const ttlDays = number('DSBOT_LINK_DEVICE_TTL_DAYS')
const mbPerHour = number('DSBOT_LINK_MAX_MB_PER_HOUR')
const maxBufferedMb = number('DSBOT_LINK_MAX_BUFFERED_MB')
const authMode = parseAuthMode(env.DSBOT_LINK_AUTH_MODE)
const rawSocketMode = env.DSBOT_LINK_SOCKET_MODE
const parsedSocketMode = rawSocketMode && /^[0-7]{3,4}$/.test(rawSocketMode) ? parseInt(rawSocketMode, 8) : undefined
if (rawSocketMode && parsedSocketMode === undefined) {
  console.warn(`DS Bot link Server: ignoring invalid DSBOT_LINK_SOCKET_MODE="${rawSocketMode}" (expected octal like 0660).`)
}

const server = await startRelayServer({
  port: Number(env.PORT ?? 8787),
  host: env.HOST ?? '0.0.0.0',
  socketPath: env.DSBOT_LINK_SOCKET_PATH || undefined,
  socketMode: parsedSocketMode,
  dataFile: env.DSBOT_LINK_DATA,
  webDir: env.DSBOT_LINK_WEB_DIR,
  trustProxy: env.DSBOT_LINK_TRUST_PROXY === '1',
  maxSockets: number('DSBOT_LINK_MAX_SOCKETS'),
  maxLinks: number('DSBOT_LINK_MAX_LINKS'),
  maxPendingLinksPerHost: number('DSBOT_LINK_MAX_PENDING_LINKS_PER_HOST'),
  maxConnectRequestsPerHostPerSecond: number('DSBOT_LINK_MAX_CONNECT_REQUESTS_PER_HOST_PER_SECOND'),
  connectRequestBurstPerHost: number('DSBOT_LINK_CONNECT_REQUEST_BURST_PER_HOST'),
  clientIdleTimeoutMs: number('DSBOT_LINK_CLIENT_IDLE_TIMEOUT_MS'),
  maxSocketsPerAddress: number('DSBOT_LINK_MAX_SOCKETS_PER_ADDRESS'),
  maxNewDevicesPerHour: number('DSBOT_LINK_MAX_NEW_DEVICES_PER_HOUR'),
  maxBytesPerHour: mbPerHour === undefined ? undefined : mbPerHour * 1024 * 1024,
  maxTotalBufferedBytes: maxBufferedMb === undefined ? undefined : maxBufferedMb * 1024 * 1024,
  deviceTtlMs: ttlDays === undefined ? undefined : ttlDays * 86_400_000,
  ...(authMode !== 'off' || env.DSBOT_LINK_AUTH_ISSUER ? {
    accountAuth: {
      mode: authMode,
      issuer: env.DSBOT_LINK_AUTH_ISSUER,
      audience: env.DSBOT_LINK_AUTH_AUDIENCE,
      jwksUrl: env.DSBOT_LINK_AUTH_JWKS_URL,
      publicKey: env.DSBOT_LINK_AUTH_PUBLIC_KEY,
    },
  } : {}),
})
console.log(`DS Bot link Server: ${server.url}`)
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void server.close().then(() => process.exit(0)) })
}
