// Strict self-contained CSP for inline chat-stream HTML cards.
// Adapted from @klarkxy/dsh-deep-view (Apache-2.0).
export const INLINE_SELF_CONTAINED_CSP_POLICY = "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data: blob:; media-src data: blob:; connect-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'"
export const INLINE_SELF_CONTAINED_CSP = `<meta http-equiv="Content-Security-Policy" content="${INLINE_SELF_CONTAINED_CSP_POLICY}">`
