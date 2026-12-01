const prefixReusableCompactions = new WeakSet()

export function markPrefixReusableCompaction(options) {
  if (options !== null && typeof options === 'object') prefixReusableCompactions.add(options)
  return options
}

export function unmarkPrefixReusableCompaction(options) {
  if (options !== null && typeof options === 'object') prefixReusableCompactions.delete(options)
}

export function isPrefixReusableCompaction(options) {
  return options !== null && typeof options === 'object' && prefixReusableCompactions.has(options)
}

export function carryPrefixReusableCompaction(from, to) {
  if (isPrefixReusableCompaction(from) && to !== null && typeof to === 'object') {
    prefixReusableCompactions.add(to)
  }
  return to
}
