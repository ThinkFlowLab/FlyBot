// OAuth sign-in for connectors, on the official MCP SDK auth helpers. Discovery:
// an unauthenticated request → 401 WWW-Authenticate → protected-resource
// metadata (well-known fallback; AS metadata on the MCP origin for older
// servers) → AS metadata. Client: catalog → CIMD → DCR → needs-client.
// Loaded on the first OAuth call so plugin startup does not pull in the MCP SDK
// when no OAuth connector runs.
let mcpClient
const loadMcpClient = () => (mcpClient ??= import('@modelcontextprotocol/client'))

const TIMEOUT_MS = 20_000
// The loopback port the client-metadata document at this address may name.
export const FIXED_CALLBACK_PORT = 38517
export const CIMD_CLIENT_ID = 'https://dsbot.app/oauth/client.json'

const timed = (request = fetch) => (url, init) => request(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS) })

// Strict issuer validation runs first. Some real authorization servers publish a
// mismatched issuer in otherwise valid metadata; only that concrete SDK failure
// uses its narrow skip flag, while schema parsing and every other check still run.
const authorizationServerMetadata = async (authorizationServerUrl, send) => {
  const { discoverAuthorizationServerMetadata, IssuerMismatchError } = await loadMcpClient()
  try {
    return await discoverAuthorizationServerMetadata(authorizationServerUrl, { fetchFn: send })
  } catch (error) {
    if (!(error instanceof IssuerMismatchError) || error.kind !== 'metadata') return undefined
    return discoverAuthorizationServerMetadata(authorizationServerUrl, { fetchFn: send, skipIssuerValidation: true }).catch(() => undefined)
  }
}

const https = (url, what) => {
  if (!/^https:\/\//i.test(String(url))) throw new Error(`${what} addresses must start with https://`)
}

// Probes the MCP server and resolves the authorization server and its metadata.
export async function discover(serverUrl, { fetch: request = fetch, originFallback = true } = {}) {
  const {
    discoverOAuthProtectedResourceMetadata,
    extractWWWAuthenticateParams,
  } = await loadMcpClient()
  const send = timed(request)
  https(serverUrl, 'Connector')
  let challenge = {}
  try {
    const probe = await send(serverUrl, { method: 'POST', headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' }, body: '{}' })
    if (probe.status === 401 || probe.status === 403) challenge = extractWWWAuthenticateParams(probe)
  } catch { /* discovery below still tries the well-known paths */ }
  let resourceMetadata
  try {
    resourceMetadata = await discoverOAuthProtectedResourceMetadata(serverUrl, { resourceMetadataUrl: challenge.resourceMetadataUrl }, send)
  } catch { resourceMetadata = undefined }
  // Older servers publish AS metadata on the MCP origin with no protected-resource doc.
  const asUrl = resourceMetadata?.authorization_servers?.[0] ?? (originFallback ? new URL(serverUrl).origin : serverUrl)
  const metadata = await authorizationServerMetadata(asUrl, send)
  const scope = challenge.scope ?? resourceMetadata?.scopes_supported?.join(' ')
  return {
    authorizationServerUrl: String(asUrl),
    metadata,
    resourceMetadata,
    scope,
    // RFC 8707: the resource parameter always goes out; the PRM's own id wins.
    resource: resourceMetadata?.resource ?? String(serverUrl),
  }
}

// Picks how this attempt identifies itself to the AS. Returns {clientInformation,
// via, store} or null when nothing works — the row then shows the client form.
// `stored` is the client state saved last time; `persist` writes DCR results.
export async function resolveClient(entry, discovery, redirectUri, fixedPort, stored, { fetch: request = fetch, persist } = {}) {
  const catalogClient = entry.auth?.client?.id
  if (catalogClient) return { via: 'catalog', clientInformation: { client_id: catalogClient } }
  if (stored?.clientId) {
    const expired = Number.isFinite(stored.secretExpiresAt) && stored.secretExpiresAt * 1000 <= Date.now()
    const uriMissing = Array.isArray(stored.redirectUris) && !stored.redirectUris.includes(redirectUri)
    // A stored CIMD client still needs the fixed port its document names and AS support;
    // any other stored client must match the discovered trust scope so a client_secret
    // never travels to a different issuer or token endpoint origin.
    const scopeOk = stored.via === 'cimd'
      ? fixedPort && discovery.metadata?.client_id_metadata_document_supported === true
      : clientScopeMatches(stored, discovery)
    const usable = !expired && !uriMissing && scopeOk
    // A confidential client signs the token request with its secret, whether it was
    // registered (DCR) or typed in by hand: without it the AS answers bad_client_secret.
    // A CIMD client is public, so a secret left behind by an earlier DCR client must not
    // travel with it.
    const secret = stored.via !== 'cimd' && stored.clientSecret ? { client_secret: stored.clientSecret } : {}
    if (usable) return { via: stored.via, clientInformation: { client_id: stored.clientId, ...secret } }
  }
  const metadata = discovery.metadata
  if (metadata?.client_id_metadata_document_supported === true && fixedPort) {
    return { via: 'cimd', clientInformation: { client_id: CIMD_CLIENT_ID } }
  }
  if (typeof metadata?.registration_endpoint === 'string') {
    const { registerClient } = await loadMcpClient()
    const clientMetadata = {
      client_name: 'DS Bot',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }
    let full
    try {
      full = await registerClient(discovery.authorizationServerUrl, { metadata, clientMetadata, scope: discovery.scope, fetchFn: timed(request) })
    } catch (error) {
      // An authorization server may refuse RFC 7591 registration outright (Figma
      // does). The row then asks for the client ID of an app the user registered,
      // instead of ending the sign-in on the server's rejection; a network failure
      // still surfaces, because that is not a client we can work around.
      if (typeof error?.status !== 'number') throw error
      return null
    }
    const info = {
      via: 'dcr',
      clientId: full.client_id,
      clientSecret: full.client_secret,
      redirectUris: full.redirect_uris ?? [redirectUri],
      secretExpiresAt: full.client_secret_expires_at,
      ...clientTrustScope(discovery),
    }
    await persist?.(info)
    return { via: 'dcr', clientInformation: { client_id: full.client_id, ...(full.client_secret ? { client_secret: full.client_secret } : {}) } }
  }
  return null
}

// Browser PKCE: the SDK makes the S256 verifier and the URL.
export async function beginBrowser(discovery, clientInformation, redirectUri, { state, scope } = {}) {
  const { startAuthorization } = await loadMcpClient()
  const { authorizationUrl, codeVerifier } = await startAuthorization(discovery.authorizationServerUrl, {
    metadata: discovery.metadata,
    clientInformation,
    redirectUrl: redirectUri,
    scope: scope ?? discovery.scope,
    state,
    resource: discovery.resource,
  })
  return { url: String(authorizationUrl), codeVerifier }
}

export async function exchange(discovery, clientInformation, { code, codeVerifier, redirectUri, iss }, { fetch: request = fetch } = {}) {
  const { exchangeAuthorization } = await loadMcpClient()
  return exchangeAuthorization(discovery.authorizationServerUrl, {
    metadata: discovery.metadata,
    clientInformation,
    authorizationCode: code,
    iss,
    codeVerifier,
    redirectUri,
    resource: discovery.resource,
    fetchFn: timed(request),
  })
}

const invalidGrant = (error) => {
  for (const field of [error?.error, error?.code, error?.name]) {
    if (typeof field === 'string' && /invalid_grant/i.test(field)) return true
  }
  return /invalid_grant/i.test(String(error?.message ?? error))
}
export { invalidGrant }

export async function refreshTokens(discovery, clientInformation, refreshToken, { scope, expectedTokenEndpointOrigin, fetch: request = fetch } = {}) {
  // Defense-in-depth: verify the exact token endpoint origin the SDK will post
  // to right before any refresh_token or client_secret leaves the process.
  const actualOrigin = tokenEndpointOrigin(discovery?.authorizationServerUrl, discovery?.metadata)
  const allowedOrigin = typeof expectedTokenEndpointOrigin === 'string' && expectedTokenEndpointOrigin !== ''
    ? expectedTokenEndpointOrigin
    : typeof discovery?.tokenEndpointOrigin === 'string' && discovery.tokenEndpointOrigin !== ''
      ? discovery.tokenEndpointOrigin
      : originOf(discovery?.authorizationServerUrl)
  if (actualOrigin === undefined || allowedOrigin === undefined || actualOrigin !== allowedOrigin) {
    throw lockError()
  }
  const { refreshAuthorization } = await loadMcpClient()
  return refreshAuthorization(discovery.authorizationServerUrl, {
    metadata: discovery.metadata,
    clientInformation,
    refreshToken,
    scope: scope ?? discovery.scope,
    resource: discovery.resource,
    fetchFn: timed(request),
  })
}

export const originOf = (url) => {
  if (typeof url !== 'string' || url === '') return undefined
  try { return new URL(url).origin } catch { return undefined }
}

// Where the SDK sends the token request — the only traffic carrying the
// refresh token and client secret. `metadata.token_endpoint` wins and the SDK
// defaults to `/token` on the authorization server.
export const tokenEndpointOrigin = (authorizationServerUrl, metadata) => {
  try {
    const endpoint = metadata?.token_endpoint !== undefined
      ? metadata.token_endpoint
      : new URL('/token', authorizationServerUrl)
    return new URL(endpoint).origin
  } catch {
    return undefined
  }
}

// The SDK's issuer comparison: exact, tolerating one trailing slash either way.
const issuersMatch = (a, b) => typeof a === 'string' && typeof b === 'string' && (a === b || (a.endsWith('/') && a.slice(0, -1) === b) || (b.endsWith('/') && b.slice(0, -1) === a))

export const clientTrustScope = (discovery) => {
  const authorizationServerOrigin = originOf(discovery?.authorizationServerUrl)
  const tokenOrigin = tokenEndpointOrigin(discovery?.authorizationServerUrl, discovery?.metadata)
  const issuer = typeof discovery?.metadata?.issuer === 'string' && discovery.metadata.issuer !== ''
    ? discovery.metadata.issuer
    : undefined
  return {
    ...(authorizationServerOrigin !== undefined ? { authorizationServerOrigin } : {}),
    ...(issuer !== undefined ? { issuer } : {}),
    ...(tokenOrigin !== undefined ? { tokenEndpointOrigin: tokenOrigin } : {}),
  }
}

export const clientScopeMatches = (stored, discovery) => {
  const current = clientTrustScope(discovery)
  if (current.authorizationServerOrigin === undefined || current.tokenEndpointOrigin === undefined) return false
  const hasAsOrigin = typeof stored?.authorizationServerOrigin === 'string' && stored.authorizationServerOrigin !== ''
  const hasIssuer = typeof stored?.issuer === 'string' && stored.issuer !== ''
  const hasTokenOrigin = typeof stored?.tokenEndpointOrigin === 'string' && stored.tokenEndpointOrigin !== ''
  if (!hasAsOrigin && !hasIssuer && !hasTokenOrigin) {
    // Any confidential client (DCR or manual) without a recorded trust scope
    // cannot prove its client_secret belongs to this authorization server.
    if (typeof stored?.clientSecret === 'string' && stored.clientSecret !== '') return false
    return true
  }
  if (hasAsOrigin && stored.authorizationServerOrigin !== current.authorizationServerOrigin) return false
  if (hasTokenOrigin && stored.tokenEndpointOrigin !== current.tokenEndpointOrigin) return false
  if (hasIssuer && !issuersMatch(current.issuer, stored.issuer)) return false
  if (!hasTokenOrigin && hasAsOrigin && current.tokenEndpointOrigin !== stored.authorizationServerOrigin) return false
  return true
}

// Fail-closed: a connected row's refresh must never carry the refresh token or
// client secret to an origin or issuer the sign-in did not establish.
export const lockError = () => {
  const error = new Error('The service changed its sign-in server identity. Tokens were not sent. Connect the service again.')
  error.code = 'oauth-lock'
  return error
}

const discoveryError = () => {
  const error = new Error('Could not verify the sign-in server metadata. Tokens were not sent.')
  error.code = 'oauth-discovery'
  return error
}

// Re-discovers AS metadata for a stored authorization server (after a restart).
// Sign-ins from the lock onward pin the issuer and the token endpoint origin:
// re-discovery must load valid metadata and prove both match, failing closed on
// missing/invalid metadata rather than letting the SDK default to `${asUrl}/token`.
// Legacy rows connected before pins existed only know the authorization server,
// so on both strict and fallback paths their token endpoint must stay on the
// authorization server's own origin; cross-origin token endpoints require a fresh
// sign-in that establishes an explicit pin.
export async function rediscover(stored, { fetch: request = fetch } = {}) {
  const asOrigin = originOf(stored?.authorizationServerUrl)
  const hasIssuerPin = typeof stored?.issuer === 'string' && stored.issuer !== ''
  const hasOriginPin = typeof stored?.tokenEndpointOrigin === 'string' && stored.tokenEndpointOrigin !== ''
  const pinned = hasIssuerPin || hasOriginPin
  const expectedOrigin = hasOriginPin ? stored.tokenEndpointOrigin : asOrigin
  if (asOrigin === undefined || expectedOrigin === undefined) throw lockError()

  const send = timed(request)
  const metadata = await authorizationServerMetadata(stored.authorizationServerUrl, send)
  if (metadata === undefined) {
    if (pinned) throw discoveryError()
    return {
      authorizationServerUrl: stored.authorizationServerUrl,
      metadata: undefined,
      resource: stored.resource,
      scope: stored.scope,
      tokenEndpointOrigin: expectedOrigin,
    }
  }
  const endpointOrigin = tokenEndpointOrigin(stored.authorizationServerUrl, metadata)
  if (endpointOrigin === undefined || endpointOrigin !== expectedOrigin) throw lockError()
  if (hasIssuerPin && !issuersMatch(metadata.issuer, stored.issuer)) throw lockError()
  if (hasOriginPin && (typeof metadata.token_endpoint !== 'string' || metadata.token_endpoint === '')) throw lockError()
  return {
    authorizationServerUrl: stored.authorizationServerUrl,
    metadata,
    resource: stored.resource,
    scope: stored.scope,
    tokenEndpointOrigin: expectedOrigin,
  }
}

// --- GitHub device flow -------------------------------------------------

const post = async (send, url, params) => {
  const response = await send(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
  })
  const body = await response.json().catch(() => ({}))
  return { status: response.status, body }
}

export async function deviceBegin(clientId, scope, { fetch: request = fetch, endpoints } = {}) {
  const send = timed(request)
  const codeUrl = endpoints?.deviceCode ?? 'https://github.com/login/device/code'
  const { status, body } = await post(send, codeUrl, { client_id: clientId, ...(scope ? { scope } : {}) })
  if (status !== 200 || typeof body.device_code !== 'string') throw new Error(body.error_description ?? `Device sign-in was refused (${status})`)
  return {
    deviceCode: body.device_code,
    userCode: body.user_code,
    verificationUri: body.verification_uri ?? 'https://github.com/login/device',
    interval: Number(body.interval) || 5,
    expiresAt: Date.now() + (Number(body.expires_in) || 900) * 1000,
  }
}

// One poll step. Returns {state:'pending'|'slow_down'|'done'|'error', ...}.
export async function devicePoll(clientId, device, { fetch: request = fetch, endpoints } = {}) {
  const send = timed(request)
  const tokenUrl = endpoints?.accessToken ?? 'https://github.com/login/oauth/access_token'
  const { status, body } = await post(send, tokenUrl, {
    client_id: clientId,
    device_code: device.deviceCode,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  })
  if (status === 200 && typeof body.access_token === 'string') return { state: 'done', token: body.access_token, refreshToken: body.refresh_token, expiresIn: body.expires_in }
  const error = body.error
  if (error === 'authorization_pending') return { state: 'pending' }
  if (error === 'slow_down') return { state: 'slow_down' }
  return { state: 'error', error: body.error_description ?? error ?? `Sign-in failed (${status})` }
}
