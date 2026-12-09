import { createElement as h, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { chatOfSession } from '../../../ds-bot/src/client/draft-keep.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { lruSet } from '../../../ds-bot/src/client/lru.js'
import { newSendRequestId, updateSendRequest } from '../../../ds-bot/src/client/send-request.js'
import { currentPart } from '../../../ds-bot/src/client/text.js'
import { TextSelectionAction } from '../../../ds-bot/src/client/text-annotation.js'
import { writeClipboard } from '../../../ds-bot/src/client/dsh-primitives.js'
import { Transcript, adaptRoomItem, adaptRoomItems, mergeIncrementalItems, mergeLatestPage } from './chat-transcript.js'
import {
  ComposerArea,
  bytesToBase64,
  clearFailedSends,
  extractDroppedFiles,
  pruneFailedSends,
  stageAttachmentItems,
  withdrawQueuedText,
} from './composer-area.js'
import { formatClassicFileMention } from './composer-menus.js'
import { revokeUrl } from './failed-send-bar.js'
import { ChatErrorBoundary } from './error-boundary.js'
import { queueRowText } from './queue-dock.js'
import { createClassicSessionData } from './classic-session-data.js'
import { ClassicPromptTrace, ClassicSessionBar, ClassicStatsFooter, useClassicTab } from './classic-session-ui.js'
import { consumeActiveWorkspaceDrag, matchesWorkspaceDragDrop, peekActiveWorkspaceDrag } from './workspace-drag.js'
import { readContainerSelection } from './text-selection.js'

const EMPTY_OBJ = {}
const EMPTY_LIST = Object.freeze([])
const NO_OBJ_HOOK = selector => selector(EMPTY_OBJ)
const MAX_CONFIRMED_SENDS = 256
const hasRequestId = id => typeof id === 'string' && id !== ''
const matchesRequest = (entry, id) => entry.requestId === id || entry.request.requestId === id

export {
  ComposerArea,
  Transcript,
  adaptRoomItem,
  adaptRoomItems,
  bytesToBase64,
  clearFailedSends,
  mergeIncrementalItems,
  mergeLatestPage,
  pruneFailedSends,
}

const WORKSPACE_FILE_MIME = 'application/x-dsb-workspace-file'

function dragTypesOf(dataTransfer) {
  const types = dataTransfer?.types
  if (!types) return []
  return typeof types.includes === 'function' ? types : Array.from(types)
}

function hasWorkspaceFileDrag(dataTransfer) {
  return dragTypesOf(dataTransfer).includes(WORKSPACE_FILE_MIME) || peekActiveWorkspaceDrag() !== null
}

function hasFileDrag(dataTransfer) {
  const types = dragTypesOf(dataTransfer)
  return types.includes('Files') || types.includes(WORKSPACE_FILE_MIME) || peekActiveWorkspaceDrag() !== null
}

function parseWorkspaceFilePayload(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return null
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text)
      if (typeof parsed?.path === 'string' && parsed.path.trim() !== '') {
        return { path: parsed.path.trim(), kind: parsed.kind === 'directory' || parsed.kind === 'dir' ? 'directory' : 'file' }
      }
    } catch { /* fall through to plain string */ }
  }
  const isDir = text.endsWith('/') && text !== '/'
  return { path: text, kind: isDir ? 'directory' : 'file' }
}

function revokeEntryUrls(entry) {
  if (entry?.settled !== true || entry.revoked === true) return
  entry.revoked = true
  for (const url of entry.previewUrls ?? []) revokeUrl(url)
}

const SELECTION_SESSION_STATE = Object.freeze({ removed: false, subagent: null })
const useSelectionSession = selector => selector(SELECTION_SESSION_STATE)
const selectionHostT = key => (key === 'quote.add' ? t('Quote') : t(key))

function isMacPlatform() {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '')
}

async function copySelectedText(text) {
  if (!text) return false
  try {
    const ok = await writeClipboard(text)
    if (ok !== false) return true
  } catch { /* fall through to navigator.clipboard */ }
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* ignore */ }
  return false
}

export const TextSelectionOverlay = memo(function TextSelectionOverlay({ sessionId, containerRef, insertQuoteRef, canQuote = true, actions, useRoster }) {
  const [selection, setSelection] = useState(null)
  const [box, setBox] = useState(null)
  const hostRef = useRef(null)
  const seqRef = useRef(0)
  const interactingRef = useRef(false)

  const dismiss = useCallback(() => {
    interactingRef.current = false
    setSelection(null)
    setBox(null)
  }, [])

  const clearSelection = useCallback(() => {
    try { window.getSelection?.()?.removeAllRanges?.() } catch { /* ignore */ }
  }, [])

  const readText = useCallback(() => {
    const raw = window.getSelection?.()?.toString?.() ?? ''
    if (raw.trim() !== '') return raw.trim()
    return selection?.text ?? null
  }, [selection])

  const readCopyText = useCallback(() => {
    const raw = window.getSelection?.()?.toString?.() ?? ''
    if (raw.trim() !== '') return raw
    return selection?.rawText ?? selection?.text ?? null
  }, [selection])

  const inputActions = useMemo(() => {
    const insertQuote = (raw, annotation) => insertQuoteRef?.current?.(raw, annotation) === true
    return { insertQuote, insertAnnotation: insertQuote }
  }, [insertQuoteRef])

  const place = useCallback((rect) => {
    if (!rect || typeof window === 'undefined') return null
    const pad = 12
    const vw = window.innerWidth || 1280
    const vh = window.innerHeight || 800
    const measuredW = hostRef.current?.offsetWidth || 210
    const measuredH = hostRef.current?.offsetHeight || 36
    const centerX = rect.left + rect.width / 2
    const left = Math.max(pad, Math.min(vw - measuredW - pad, Math.round(centerX - measuredW / 2)))
    const preferTop = Math.round(rect.top - measuredH - 8)
    const top = preferTop >= pad ? preferTop : Math.max(pad, Math.min(vh - measuredH - pad, Math.round(rect.bottom + 8)))
    return { left, top }
  }, [])

  const hasSelection = selection !== null

  useEffect(() => {
    interactingRef.current = false
    dismiss()
  }, [sessionId, dismiss])

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return undefined
    const isInHost = (node) => Boolean(hostRef.current && node && hostRef.current.contains(node))
    const capture = (event) => {
      if (event?.type === 'mouseup' && (event.button === 2 || (event.button === 0 && event.ctrlKey && isMacPlatform()))) return
      if (isInHost(event?.target) || isInHost(document.activeElement) || interactingRef.current) return
      const found = readContainerSelection(containerRef.current, window.getSelection?.())
      if (!found) {
        dismiss()
        return
      }
      setSelection((prev) => {
        if (event?.type !== 'mouseup'
          && prev
          && prev.text === found.text
          && prev.rawText === found.rawText
          && prev.quotable === found.quotable
          && Math.abs(prev.rect.top - found.rect.top) < 2
          && Math.abs(prev.rect.left - found.rect.left) < 2) {
          return prev
        }
        seqRef.current += 1
        return { key: seqRef.current, text: found.text, rawText: found.rawText, rect: found.rect, quotable: found.quotable }
      })
    }
    // Never preventDefault on contextmenu so the OS/browser native right-click menu
    // opens with full system actions (Look Up, Copy, Speech, Services, etc.). Hide
    // the floating pill bar so it does not overlap the native menu.
    const onContextMenu = (event) => {
      if (isInHost(event?.target) || isInHost(document.activeElement) || interactingRef.current) return
      setSelection(prev => (prev ? null : prev))
      setBox(prev => (prev ? null : prev))
    }
    document.addEventListener('mouseup', capture)
    document.addEventListener('keyup', capture)
    document.addEventListener('contextmenu', onContextMenu)
    return () => {
      document.removeEventListener('mouseup', capture)
      document.removeEventListener('keyup', capture)
      document.removeEventListener('contextmenu', onContextMenu)
    }
  }, [containerRef, dismiss])

  useEffect(() => {
    if (!hasSelection || typeof document === 'undefined' || typeof window === 'undefined') {
      interactingRef.current = false
      return undefined
    }
    const isInHost = (node) => Boolean(hostRef.current && node && hostRef.current.contains(node))
    const onPointerDown = (event) => {
      if (isInHost(event.target)) {
        interactingRef.current = true
        return
      }
      // Keep selection intact on right-click so the native OS context menu receives it.
      if (event.button === 2 || (event.button === 0 && event.ctrlKey && isMacPlatform())) return
      interactingRef.current = false
      setSelection(prev => (prev ? null : prev))
      setBox(prev => (prev ? null : prev))
    }
    const onFocusIn = (event) => {
      if (isInHost(event.target)) interactingRef.current = true
    }
    const onSelectionChange = () => {
      if (interactingRef.current || isInHost(document.activeElement)) return
      const sel = window.getSelection?.()
      if (!sel || sel.isCollapsed || sel.toString().trim() === '') dismiss()
    }
    const onScroll = () => {
      if (interactingRef.current || isInHost(document.activeElement)) return
      dismiss()
    }
    const scroller = containerRef.current
    document.addEventListener('selectionchange', onSelectionChange)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('focusin', onFocusIn, true)
    scroller?.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
      scroller?.removeEventListener('scroll', onScroll)
    }
  }, [hasSelection, containerRef, dismiss])

  useLayoutEffect(() => {
    if (!selection) { setBox(null); return undefined }
    const reposition = () => setBox(place(selection.rect))
    reposition()
    window.addEventListener('resize', reposition)
    return () => window.removeEventListener('resize', reposition)
  }, [selection, place])

  if (!selection || typeof document === 'undefined' || !document.body) return null
  const style = box ? { left: `${box.left}px`, top: `${box.top}px` } : { left: `${Math.max(12, Math.round(selection.rect.left))}px`, top: `${Math.max(12, Math.round(selection.rect.top - 44))}px`, visibility: 'hidden' }
  return createPortal(
    h('div', { ref: hostRef, className: 'dsb-selection-host', style },
      h(TextSelectionAction, {
        key: selection.key,
        sessionId,
        dismiss,
        readText,
        readCopyText,
        clearSelection,
        inputActions,
        useSession: useSelectionSession,
        useRoster,
        actions,
        t: selectionHostT,
        onCopy: copySelectedText,
        canQuote: Boolean(canQuote && selection.quotable !== false),
      })),
    document.body,
  )
})

// One conversation in the main view, split into `Transcript` (subscribes to the live
// streaming session log) and `ComposerArea` (composer, docks, and queue, isolated from
// streaming frames so streaming tokens never re-render the input or docks).
export function Chat({ sessionId, team, registry, classic = false, sessionControls, onSessionControlsChange, onViewingSubagentChange, onSubagentCatalogChange, openSubagentRef }) {
  const { actions, hooks, chat: feed } = team
  const bot = hooks.useRoster(value => value.byId[sessionId])
  const room = hooks.useRoster(value => value.roomsById[sessionId])
  const isRoom = room !== undefined
  // Always follow the Bot's current segment (parts may roll over mid-conversation).
  const activeSessionId = isRoom ? sessionId : (bot ? currentPart(bot) : sessionId)
  const agentId = hooks.useRoster(value => (!isRoom && !bot ? (value.agentOf?.[activeSessionId] ?? value.agentOf?.[sessionId]) : undefined))
  const readOnly = hooks.useRoster(value => Boolean(value.readOnly))
  const isAgent = agentId !== undefined
  const isClassic = Boolean(classic || isAgent)
  const classicSessionId = isAgent ? activeSessionId : null
  const classicData = useMemo(() => classicSessionId ? createClassicSessionData(classicSessionId) : null, [classicSessionId])
  const classicTabs = useClassicTab()
  const traceActive = Boolean(classicData && classicTabs.tab === 'trace')
  const name = bot?.name ?? room?.name ?? (isAgent ? 'DSH Agent' : '')

  const [pending, setPending] = useState([])
  const [dragging, setDragging] = useState(false)
  const [draggingWorkspaceFile, setDraggingWorkspaceFile] = useState(false)
  const [subagentStack, setSubagentStack] = useState([])
  const [dmWriting, setDmWriting] = useState(false)
  const [retryableFailure, setRetryableFailure] = useState(null)
  const sendGen = useRef(0)
  const dragDepth = useRef(0)
  const addFilesRef = useRef(undefined)
  const withdrawRef = useRef(undefined)
  const insertQuoteRef = useRef(undefined)
  const insertTextRef = useRef(undefined)
  const runningRef = useRef(false)
  const transcriptRef = useRef(null)
  const pendingRef = useRef(undefined)
  pendingRef.current = pending
  const isRoomRef = useRef(isRoom)
  isRoomRef.current = isRoom
  const chatRef = useRef(null)
  const [composerRootEl, setComposerRootEl] = useState(null)
  const scroller = useRef(null)
  const seenQueuedIdsRef = useRef(new Set())
  const confirmedSendsRef = useRef(new Map())

  useEffect(() => {
    sendGen.current += 1
    setSubagentStack([])
    setDmWriting(false)
    setRetryableFailure(null)
    seenQueuedIdsRef.current = new Set()
    setPending((list) => {
      for (const entry of list) {
        entry.removed = true
        revokeEntryUrls(entry)
      }
      return []
    })
  }, [activeSessionId])

  useEffect(() => () => {
    for (const entry of pendingRef.current ?? []) {
      entry.removed = true
      revokeEntryUrls(entry)
    }
  }, [])

  const onWritingChange = useCallback((next) => {
    const flag = Boolean(next)
    setDmWriting(prev => (prev === flag ? prev : flag))
  }, [])

  const clearPendingUsers = useCallback((freshUsers, initial) => {
    for (const { requestId } of freshUsers) {
      if (hasRequestId(requestId)) lruSet(confirmedSendsRef.current, requestId, true, MAX_CONFIRMED_SENDS)
    }
    setPending((list) => {
      if (list.length === 0) return list
      const next = list.slice()
      const removed = []
      for (const item of freshUsers) {
        const itemImages = item.images ?? item.imageRefs?.length ?? 0
        const itemFiles = item.fileCount ?? item.fileRefs?.length ?? (Array.isArray(item.files) ? item.files.length : 0)
        const at = hasRequestId(item.requestId)
          ? next.findIndex(entry => matchesRequest(entry, item.requestId))
          : next.findIndex(entry => entry.text === item.text
            && entry.imageCount === itemImages
            && entry.fileCount === itemFiles
            && (!initial || !Number.isFinite(item.time) || item.time >= entry.time - 2000))
        if (at >= 0) removed.push(...next.splice(at, 1))
      }
      for (const entry of removed) {
        entry.removed = true
        revokeEntryUrls(entry)
      }
      return next.length === list.length ? list : next
    })
  }, [])

  const onSessionUser = useCallback((text, time, initial, summary) => {
    clearPendingUsers([{
      text,
      time,
      requestId: summary?.requestId,
      images: summary?.images ?? 0,
      fileCount: summary?.files ?? 0,
    }], initial)
  }, [clearPendingUsers])

  const viewingSubagent = !isRoom && subagentStack.length > 0 ? subagentStack.at(-1) : null
  const subagentContinuable = Boolean(viewingSubagent && viewingSubagent.mode === 'continuable')
  const subagentReadOnly = Boolean(viewingSubagent && !subagentContinuable)
  useEffect(() => {
    onViewingSubagentChange?.(Boolean(viewingSubagent))
    return () => { onViewingSubagentChange?.(false) }
  }, [Boolean(viewingSubagent), onViewingSubagentChange])
  const viewedSessionId = viewingSubagent ? viewingSubagent.sessionId : activeSessionId
  const composerSessionId = subagentContinuable ? viewedSessionId : activeSessionId
  const subagentAncestors = useMemo(() => {
    if (!viewingSubagent || subagentStack.length <= 1 || !activeSessionId) return undefined
    return [
      { sessionId: activeSessionId },
      ...subagentStack.slice(0, -1).map(item => ({ sessionId: item.sessionId, ...(item.mode ? { mode: item.mode } : {}) })),
    ]
  }, [viewingSubagent, subagentStack, activeSessionId])
  const openSubagent = useCallback((entry) => {
    if (!entry?.sessionId || !entry?.parentSessionId) return
    transcriptRef.current?.resetFollow?.()
    setSubagentStack(prev => (prev.at(-1)?.sessionId === entry.sessionId ? prev : [...prev, entry]))
  }, [])
  useEffect(() => {
    if (!openSubagentRef) return undefined
    openSubagentRef.current = openSubagent
    return () => {
      if (openSubagentRef.current === openSubagent) openSubagentRef.current = null
    }
  }, [openSubagentRef, openSubagent])
  useEffect(() => {
    if (viewedSessionId === activeSessionId) return
    sendGen.current += 1
    setDmWriting(false)
    seenQueuedIdsRef.current = new Set()
    setPending((list) => {
      for (const entry of list) {
        entry.removed = true
        revokeEntryUrls(entry)
      }
      return []
    })
  }, [viewedSessionId, activeSessionId])
  const popSubagent = useCallback(() => {
    transcriptRef.current?.resetFollow?.()
    setSubagentStack(prev => prev.slice(0, -1))
  }, [])
  const selectSubagentDepth = useCallback((depth) => {
    transcriptRef.current?.resetFollow?.()
    setSubagentStack(prev => prev.slice(0, Math.max(0, depth)))
  }, [])
  const selectClassicSubagent = useCallback((path) => {
    transcriptRef.current?.resetFollow?.()
    setSubagentStack(path)
  }, [])

  useEffect(() => {
    const root = composerRootEl
    const chatEl = chatRef.current
    if (!root || !chatEl) return undefined
    let lastPx = 0
    const applyPx = (raw) => {
      const hPx = Math.round(raw)
      if (hPx > 0 && hPx !== lastPx) {
        lastPx = hPx
        const next = `${hPx}px`
        if (chatEl.style.getPropertyValue('--bt-composer-h') !== next) {
          chatEl.style.setProperty('--bt-composer-h', next)
        }
      }
    }
    applyPx(root.getBoundingClientRect?.().height ?? root.offsetHeight ?? 0)
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver((entries) => {
        const entry = entries?.[0]
        const boxH = entry?.borderBoxSize?.[0]?.blockSize ?? entry?.contentRect?.height
        applyPx(boxH ?? root.getBoundingClientRect?.().height ?? root.offsetHeight ?? 0)
      })
      observer.observe(root)
      return () => observer.disconnect()
    }
    return undefined
  }, [composerRootEl])

  // Shown at once: the message can arrive on the follow/feed before the request returns.
  const send = useCallback(async (text, items = [], options = {}) => {
    transcriptRef.current?.followBottom?.()
    const myGen = sendGen.current
    const request = options.request ?? { requestId: newSendRequestId() }
    const sendMode = options?.mode === 'steer' ? 'steer' : (options?.mode === 'queue' ? 'queue' : undefined)
    const pendingAttachments = items.map(item => (item.isImage
      ? { type: 'image', attachment: { name: item.name, previewUrl: item.previewUrl } }
      : { type: 'file', attachment: { name: item.name, bytes: item.size } }))
    const imageCount = items.filter(item => item.isImage).length
    const fileCount = items.length - imageCount
    const entry = {
      request,
      requestId: request.requestId,
      queued: runningRef.current && !isRoomRef.current && sendMode !== 'steer',
      kind: 'user',
      text,
      attachments: pendingAttachments,
      imageCount,
      fileCount,
      previewUrls: items.map(item => item.previewUrl).filter(Boolean),
      settled: false,
      removed: false,
      revoked: false,
      time: Date.now(),
    }
    const confirmed = () => confirmedSendsRef.current.has(request.requestId) || confirmedSendsRef.current.has(entry.requestId)
    setPending(list => {
      if (confirmed() || list.some(item => matchesRequest(item, request.requestId))) {
        entry.removed = true
        revokeEntryUrls(entry)
        return list
      }
      return [...list, entry]
    })
    const targetId = composerSessionId
    const cancelSent = confirmed() ? undefined
      : actions.noteSent(targetId, { requestId: entry.requestId, text: entry.text, time: entry.time })
    let staged
    const dispatchSend = async (forceReupload) => {
      if (staged === undefined || forceReupload) {
        staged = await stageAttachmentItems(items, actions, {
          forceReupload,
          pendingUploads: options?.pendingUploads,
          limits: options?.limits,
          sessionId: targetId,
        })
      }
      const sendOpts = {
        requestId: request.requestId,
        ...(staged.images.length > 0 ? { images: staged.images } : {}),
        ...(staged.files.length > 0 ? { files: staged.files } : {}),
        ...(sendMode === 'steer' ? { mode: 'steer' } : {}),
      }
      await actions.send(targetId, text, sendOpts)
    }
    try {
      try {
        await dispatchSend(false)
      } catch (firstError) {
        if (updateSendRequest(request, firstError) || (firstError?.code === 'bot/stale' && staged?.hadPreStaged)) {
          await dispatchSend(firstError.code === 'bot/stale')
        } else {
          throw firstError
        }
      }
      // Ownership of previewUrls transfers here: if pending already cleared (e.g. fast SSE or
      // rollover before React committed a re-render), revoke immediately via `entry.removed`.
      entry.settled = true
      if (entry.removed) revokeEntryUrls(entry)
      if (confirmed()) {
        if (typeof cancelSent === 'function') cancelSent()
        if (sendGen.current === myGen) clearPendingUsers([{ requestId: request.requestId }], false)
      }
    } catch (error) {
      updateSendRequest(request, error)
      if (typeof cancelSent === 'function') cancelSent()
      if (sendGen.current === myGen) {
        entry.removed = true
        setPending(list => list.filter(item => item !== entry))
      }
      throw error
    }
  }, [composerSessionId, actions, clearPendingUsers])

  const roomId = room?.id
  const botId = bot?.id
  const onStop = useMemo(() => {
    if (readOnly) return undefined
    if (subagentContinuable && viewedSessionId) {
      if (typeof actions.stopSubagent === 'function') {
        return () => actions.stopSubagent(viewedSessionId, viewingSubagent.parentSessionId)
      }
      if (agentId && typeof actions.stopAgent === 'function') {
        return () => actions.stopAgent(agentId, viewedSessionId)
      }
      return undefined
    }
    if (isRoom) {
      return typeof actions.stopRoomWork === 'function' && roomId ? () => actions.stopRoomWork(roomId) : undefined
    }
    if (botId && typeof actions.stopChat === 'function') return () => actions.stopChat(botId)
    if (agentId && typeof actions.stopAgent === 'function') return () => actions.stopAgent(agentId, activeSessionId)
    return undefined
  }, [readOnly, subagentContinuable, viewedSessionId, viewingSubagent?.parentSessionId, isRoom, roomId, botId, agentId, activeSessionId, actions])

  // Only lock the composer while waiting for an initial model assignment (no model set yet).
  // Once a Bot has a model (even if kickoff was held after a blocking failure), keep input editable.
  const waitingForModel = !subagentContinuable && bot?.waiting === true && !bot?.model
  const locked = waitingForModel || readOnly
  const useSessionQueues = hooks.useSessionQueues ?? NO_OBJ_HOOK

  // Once an optimistic message lands in the live Queue Dock, drop its faded pending bubble
  // from the transcript so queued messages are never shown twice. Track seen queue item IDs
  // so an already-queued identical message never clears a second in-flight send early.
  const queuedRows = useSessionQueues(map => map?.[composerSessionId] ?? EMPTY_LIST)
  useEffect(() => {
    if (!Array.isArray(queuedRows) || queuedRows.length === 0) return
    const seen = seenQueuedIdsRef.current
    const freshRows = []
    for (const row of queuedRows) {
      const rowId = typeof row?.id === 'string' ? row.id : ''
      if (rowId !== '') {
        if (seen.has(rowId)) continue
        seen.add(rowId)
      }
      freshRows.push(row)
    }
    if (freshRows.length === 0) return
    const queuedUsers = freshRows.map((row) => {
      const blocks = Array.isArray(row?.content) ? row.content : []
      let images = 0
      let files = 0
      for (const block of blocks) {
        if (block?.type === 'image') images += 1
        else if (block?.type === 'file') files += 1
      }
      return { text: queueRowText(blocks), images, fileCount: files, requestId: row?.source?.rpcId }
    })
    clearPendingUsers(queuedUsers, false)
  }, [queuedRows, clearPendingUsers])

  const onDragEnter = (event) => {
    if (locked || !hasFileDrag(event.dataTransfer)) return
    event.preventDefault()
    dragDepth.current += 1
    setDragging(true)
    setDraggingWorkspaceFile(hasWorkspaceFileDrag(event.dataTransfer))
  }
  const onDragOver = (event) => {
    if (locked || !hasFileDrag(event.dataTransfer)) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  }
  const onDragLeave = (event) => {
    if (dragDepth.current === 0) return
    event.preventDefault()
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) {
      setDragging(false)
      setDraggingWorkspaceFile(false)
    }
  }
  const onDrop = (event) => {
    dragDepth.current = 0
    setDragging(false)
    setDraggingWorkspaceFile(false)
    if (locked) return
    const wsRaw = typeof event.dataTransfer?.getData === 'function'
      ? event.dataTransfer.getData(WORKSPACE_FILE_MIME)
      : ''
    const internalWsDrag = consumeActiveWorkspaceDrag()
    if (wsRaw) {
      event.preventDefault()
      const wsPayload = parseWorkspaceFilePayload(wsRaw)
      if (wsPayload) {
        const mention = formatClassicFileMention(wsPayload, false, { closeDirectory: true })
        if (mention && typeof insertTextRef.current === 'function') {
          insertTextRef.current(mention.endsWith(' ') ? mention : `${mention} `)
        } else if (typeof actions.mentionWorkspaceFile === 'function') {
          actions.mentionWorkspaceFile(activeSessionId, wsPayload.path)
        } else if (mention) {
          feed?.emit?.('insert-file-mention', { sessionId: activeSessionId, path: wsPayload.path, text: mention.endsWith(' ') ? mention : `${mention} ` })
        }
      }
      return
    }
    const { files, skippedDirs } = extractDroppedFiles(event.dataTransfer)
    if (matchesWorkspaceDragDrop(internalWsDrag, files, skippedDirs)) {
      event.preventDefault()
      const wsPayload = { path: internalWsDrag.path, kind: internalWsDrag.kind === 'dir' ? 'directory' : 'file' }
      const mention = formatClassicFileMention(wsPayload, false, { closeDirectory: true })
      if (mention && typeof insertTextRef.current === 'function') {
        insertTextRef.current(mention.endsWith(' ') ? mention : `${mention} `)
      } else if (typeof actions.mentionWorkspaceFile === 'function') {
        actions.mentionWorkspaceFile(activeSessionId, wsPayload.path)
      } else if (mention) {
        feed?.emit?.('insert-file-mention', { sessionId: activeSessionId, path: wsPayload.path, text: mention.endsWith(' ') ? mention : `${mention} ` })
      }
      return
    }
    if (files.length === 0 && skippedDirs === 0) return
    event.preventDefault()
    addFilesRef.current?.(files, skippedDirs > 0 ? { skippedDirs } : null)
  }

  const onContinueFailure = useMemo(() => {
    if (readOnly || isRoom) return null
    if (botId && typeof actions.resume === 'function') return () => actions.resume(botId, { sessionId: activeSessionId })
    if (isAgent) return () => send(t('Continue'))
    return null
  }, [readOnly, isRoom, botId, isAgent, activeSessionId, actions, send])

  const activeChatId = hooks.useRoster(r => chatOfSession(r, composerSessionId)?.id ?? null)
  const activeChatKey = activeChatId ?? composerSessionId
  const onWithdraw = useCallback(
    text => withdrawQueuedText({ chatId: activeChatId, chatKey: activeChatKey, sessionId: composerSessionId, text }),
    [activeChatId, activeChatKey, composerSessionId],
  )
  const transcriptPending = useMemo(() => pending.filter(entry => !entry.queued), [pending])
  const pendingQueue = useMemo(
    () => pending.filter(entry => entry.queued).map(entry => ({
      requestId: entry.requestId,
      text: entry.text,
      attachments: (entry.attachments ?? []).map(att => (att.type === 'image'
        ? { type: 'image', value: { previewUrl: att.attachment?.previewUrl, name: att.attachment?.name } }
        : { type: 'file', value: { name: att.attachment?.name, bytes: att.attachment?.bytes } })),
    })),
    [pending],
  )

  const transcript = h(ChatErrorBoundary, { name: 'transcript', resetKey: viewedSessionId ?? activeSessionId, variant: 'pane', actions },
    h(Transcript, {
      sessionId,
      activeSessionId,
      viewedSessionId,
      viewingSubagent,
      subagentStack,
      subagentAncestors,
      bot,
      room,
      isRoom,
      isAgent,
      isClassic,
      classicData,
      name,
      readOnly,
      pending,
      transcriptPending,
      scrollerRef: scroller,
      transcriptRef,
      onClearPendingUsers: clearPendingUsers,
      onSessionUser,
      onWritingChange,
      onRetryableFailureChange: setRetryableFailure,
      onOpenSubagent: openSubagent,
      onPopSubagent: popSubagent,
      onSelectSubagentDepth: selectSubagentDepth,
      onSubagentCatalogChange,
      actions,
      hooks,
      feed,
      registry,
    }))
  const composer = h(ChatErrorBoundary, { name: 'composer', resetKey: composerSessionId, variant: 'compact', actions },
    h(ComposerArea, {
      activeSessionId,
      viewedSessionId,
      botId,
      isRoom,
      isClassic,
      name,
      locked,
      waitingForModel,
      readOnly,
      viewingSubagent,
      dmWriting,
      pendingQueue,
      composerRootRef: setComposerRootEl,
      addFilesRef,
      withdrawRef,
      insertQuoteRef,
      insertTextRef,
      retryableFailure,
      onContinueFailure,
      runningRef,
      onSend: send,
      onStop,
      onWithdraw,
      popSubagent,
      actions,
      hooks,
      feed,
      externalSessionControls: sessionControls,
      onExternalSessionControlsChange: onSessionControlsChange,
    }))
  return h('div', {
    ref: chatRef,
    className: isClassic ? 'dsb-chat dsb-classic-chat' : 'dsb-chat',
    'data-classic': isClassic ? '' : undefined,
    'data-bt-room': isRoom ? '' : undefined,
    'data-dragging': dragging || undefined,
    onDragEnter: traceActive ? undefined : onDragEnter,
    onDragOver: traceActive ? undefined : onDragOver,
    onDragLeave: traceActive ? undefined : onDragLeave,
    onDrop: traceActive ? undefined : onDrop,
  },
  dragging ? h('div', { className: 'dsb-dropzone', 'aria-hidden': true },
    h('div', { className: 'dsb-dropzone-card' }, draggingWorkspaceFile ? t('Drop to reference file') : t('Drop files to attach'))) : null,
  classicData ? h(ClassicSessionBar, {
    key: `bar:${classicSessionId}`,
    sessionId: classicSessionId,
    data: classicData,
    tabs: classicTabs,
    viewedId: viewingSubagent?.sessionId,
    onSelect: selectClassicSubagent,
  }) : null,
  classicData ? h('div', { className: 'dsb-classic-panels' },
    h('section', { ...classicTabs.panelProps('conversation'), className: 'dsb-classic-conversation', inert: traceActive },
      transcript, composer),
    h(ClassicPromptTrace, {
      key: classicSessionId,
      sessionId: classicSessionId,
      data: classicData,
      active: traceActive,
      panelProps: classicTabs.panelProps('trace'),
    })) : transcript,
  classicData ? null : composer,
  classicData && !viewingSubagent ? h(ClassicStatsFooter, { data: classicData }) : null,
  !traceActive ? h(TextSelectionOverlay, {
    sessionId: composerSessionId,
    containerRef: scroller,
    insertQuoteRef,
    canQuote: !subagentReadOnly && !readOnly && !locked,
    actions,
    useRoster: hooks.useRoster,
  }) : null)
}
