// A page that opens once a request answers with its address. In a browser the window
// is reserved inside the click gesture and addressed later: opening after the awaits
// would hit the popup blocker. The Desktop makes no window. It hands an http(s)
// address to the system browser, has no blocker, and returns null even then, so it
// gets the address itself. `close()` drops a reserved window nothing needed.
const isDesktopBridge = () => window.dshDesktop !== undefined || window.dsBotApp !== undefined

export function reserveWindow() {
  if (isDesktopBridge()) {
    return { go: (url) => { window.open(url, '_blank', 'noopener,noreferrer'); return true }, close: () => {} }
  }
  const reserved = window.open('', '_blank')
  if (reserved) reserved.opener = null
  return {
    go: (url) => {
      if (reserved) {
        reserved.location.href = url
        return true
      }
      // Embedded hosts without a desktop bridge (e.g. Electron webviews) often deny
      // about:blank on reserve, yet still open a direct http(s) URL in setWindowOpenHandler.
      return Boolean(window.open(url, '_blank', 'noopener,noreferrer'))
    },
    close: () => { reserved?.close() },
  }
}

// Opens an address now, inside the current click, without a blank-window round trip.
export function openPage(url) {
  if (isDesktopBridge()) {
    window.open(url, '_blank', 'noopener,noreferrer')
    return true
  }
  return Boolean(window.open(url, '_blank', 'noopener,noreferrer'))
}
