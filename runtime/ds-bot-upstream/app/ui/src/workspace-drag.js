// Tracks an in-progress workspace FileTree/search drag inside the same window so Electron's
// native `webContents.startDrag` (which cancels HTML5 custom MIME payloads to allow OS drag-out
// to Finder/IDEs) still drops as an `@file` reference when released onto the Chat composer.
const DRAG_TTL_MS = 15_000

let activeDrag = null
let listenersInstalled = false

function clearActiveDrag() {
  activeDrag = null
}

function clearOnIdlePointer(event) {
  if (event && event.buttons === 0) activeDrag = null
}

function ensureCleanupListeners() {
  if (listenersInstalled || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  listenersInstalled = true
  window.addEventListener('dragend', clearActiveDrag, true)
  window.addEventListener('pointerup', clearActiveDrag, true)
  window.addEventListener('blur', clearActiveDrag, true)
  window.addEventListener('mousemove', clearOnIdlePointer, true)
}

export function setActiveWorkspaceDrag(entry) {
  if (!entry || typeof entry.path !== 'string' || entry.path === '') {
    activeDrag = null
    return
  }
  ensureCleanupListeners()
  activeDrag = {
    sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : '',
    path: entry.path,
    root: typeof entry.root === 'string' ? entry.root : '',
    kind: entry.kind === 'dir' ? 'dir' : 'file',
    startedAt: Date.now(),
  }
}

export function peekActiveWorkspaceDrag() {
  if (!activeDrag) return null
  if (Date.now() - activeDrag.startedAt > DRAG_TTL_MS) {
    activeDrag = null
    return null
  }
  return activeDrag
}

export function consumeActiveWorkspaceDrag() {
  const current = peekActiveWorkspaceDrag()
  activeDrag = null
  return current
}

// Verify that a MIME-less OS file drop actually corresponds to the cached native workspace
// drag (matching kind and basename) so a stale drag that ended outside Electron never hijacks
// a subsequent unrelated file attachment dropped from Finder/Explorer.
export function matchesWorkspaceDragDrop(drag, droppedFiles = [], skippedDirs = 0) {
  if (!drag || typeof drag.path !== 'string' || drag.path === '') return false
  const list = Array.isArray(droppedFiles) ? droppedFiles : []
  const base = drag.path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || ''
  if (!base) return false
  if (drag.kind === 'dir') {
    if (list.length === 0 && skippedDirs === 1) return true
    return list.length === 1 && skippedDirs === 0 && String(list[0]?.name ?? '').toLowerCase() === base.toLowerCase()
  }
  if (skippedDirs > 0 || list.length !== 1) return false
  return String(list[0]?.name ?? '').toLowerCase() === base.toLowerCase()
}
