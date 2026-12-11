// Explicit domain-scoped route registry for the `/api/bot` channel (#3140 Step 2).
// Keeps built-in route composition in one place (`channel.js`), fails fast at startup on
// any duplicate or conflicting endpoint name, and exposes a complete runtime route list
// (explicitly registered domain routes + remaining inline `switch` cases + prefix families)
// so security boundary tests audit live routes instead of fragile source regexes.

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function assertValidEndpoint(endpoint, label) {
  if (typeof endpoint !== 'string' || endpoint.length === 0 || /\s/.test(endpoint) || FORBIDDEN_KEYS.has(endpoint)) {
    throw new TypeError(`Invalid channel endpoint name "${String(endpoint)}" in ${label}`)
  }
}

function assertValidDomain(domain) {
  if (typeof domain !== 'string' || domain.trim() === '') {
    throw new TypeError('Channel route registration requires a non-empty domain name')
  }
  return domain.trim()
}

export function createChannelRegistry({ inlineRoutes = [], prefixRoutes = [] } = {}) {
  /** @type {Map<string, { endpoint: string, domain: string, handler: Function, readOnly: boolean }>} */
  const routes = new Map()
  /** @type {Set<string>} */
  const inline = new Set()
  /** @type {Map<string, { endpoint: string, domain: string, prefix: string }>} */
  const prefixes = new Map()

  for (const endpoint of inlineRoutes) {
    assertValidEndpoint(endpoint, 'inlineRoutes')
    if (inline.has(endpoint)) {
      throw new Error(`Duplicate inline channel route "${endpoint}"`)
    }
    inline.add(endpoint)
  }

  for (const entry of prefixRoutes) {
    const domain = assertValidDomain(entry?.domain)
    const prefix = entry?.prefix
    if (typeof prefix !== 'string' || prefix.length === 0 || /\s/.test(prefix)) {
      throw new TypeError(`Invalid prefix "${String(prefix)}" for channel prefix domain "${domain}"`)
    }
    if (!Array.isArray(entry?.names)) {
      throw new TypeError(`Channel prefix domain "${domain}" requires a names array`)
    }
    for (const name of entry.names) {
      if (typeof name !== 'string' || name.length === 0 || /\s/.test(name)) {
        throw new TypeError(`Invalid suffix "${String(name)}" in channel prefix domain "${domain}"`)
      }
      const endpoint = `${prefix}${name}`
      assertValidEndpoint(endpoint, `prefix domain "${domain}"`)
      if (inline.has(endpoint)) {
        throw new Error(`Channel prefix route "${endpoint}" in domain "${domain}" conflicts with an inline channel.js switch case`)
      }
      const existing = prefixes.get(endpoint)
      if (existing !== undefined) {
        throw new Error(`Channel prefix route "${endpoint}" is already declared by domain "${existing.domain}" (conflict in "${domain}")`)
      }
      prefixes.set(endpoint, { endpoint, domain, prefix })
    }
  }

  function register(domainInput, routeTable) {
    const domain = assertValidDomain(domainInput)
    if (routeTable === null || typeof routeTable !== 'object' || Array.isArray(routeTable)) {
      throw new TypeError(`Channel route table for domain "${domain}" must be a plain object`)
    }
    const entries = Object.entries(routeTable)
    if (entries.length === 0) {
      throw new TypeError(`Channel route table for domain "${domain}" must not be empty`)
    }

    // Validate the full domain table before mutating so a conflict never leaves partial routes.
    const staged = []
    for (const [endpoint, spec] of entries) {
      assertValidEndpoint(endpoint, `domain "${domain}"`)
      if (spec === null || typeof spec !== 'object' || Array.isArray(spec) || typeof spec.handler !== 'function') {
        throw new TypeError(`Channel route "${endpoint}" in domain "${domain}" must define a handler function`)
      }
      if (spec.readOnly !== undefined && typeof spec.readOnly !== 'boolean') {
        throw new TypeError(`Channel route "${endpoint}" in domain "${domain}" has non-boolean readOnly option`)
      }
      const existingRoute = routes.get(endpoint)
      if (existingRoute !== undefined) {
        throw new Error(`Channel route "${endpoint}" is already registered by domain "${existingRoute.domain}" (conflict in "${domain}")`)
      }
      if (inline.has(endpoint)) {
        throw new Error(`Channel route "${endpoint}" conflicts with an inline channel.js switch case (conflict in "${domain}")`)
      }
      const existingPrefix = prefixes.get(endpoint)
      if (existingPrefix !== undefined) {
        throw new Error(`Channel route "${endpoint}" conflicts with prefix domain "${existingPrefix.domain}" (conflict in "${domain}")`)
      }
      staged.push({
        endpoint,
        domain,
        handler: spec.handler,
        readOnly: spec.readOnly === true,
      })
    }

    for (const entry of staged) routes.set(entry.endpoint, entry)
    return staged.map(entry => entry.endpoint).sort((a, b) => a.localeCompare(b))
  }

  function get(endpoint) {
    return typeof endpoint === 'string' ? routes.get(endpoint) : undefined
  }

  function has(endpoint) {
    return typeof endpoint === 'string' && routes.has(endpoint)
  }

  function isReadOnlyAllowed(endpoint) {
    return typeof endpoint === 'string' && routes.get(endpoint)?.readOnly === true
  }

  function list() {
    const out = []
    for (const entry of routes.values()) {
      out.push({ endpoint: entry.endpoint, domain: entry.domain, kind: 'registered', readOnly: entry.readOnly })
    }
    for (const endpoint of inline) {
      out.push({ endpoint, domain: 'inline', kind: 'inline' })
    }
    for (const entry of prefixes.values()) {
      out.push({ endpoint: entry.endpoint, domain: entry.domain, kind: 'prefix', prefix: entry.prefix })
    }
    out.sort((a, b) => a.endpoint.localeCompare(b.endpoint))
    return out
  }

  function names() {
    return list().map(entry => entry.endpoint)
  }

  function registeredNames() {
    return [...routes.keys()].sort((a, b) => a.localeCompare(b))
  }

  function inlineNames() {
    return [...inline].sort((a, b) => a.localeCompare(b))
  }

  function prefixNames() {
    return [...prefixes.keys()].sort((a, b) => a.localeCompare(b))
  }

  return {
    register,
    get,
    has,
    isReadOnlyAllowed,
    list,
    names,
    registeredNames,
    inlineNames,
    prefixNames,
  }
}
