import type { Duplex } from 'node:stream'

export const DEFAULT_UPGRADE_REJECT_TIMEOUT_MS = 1_000

const noopError = (): void => {}

export function normalizeUpgradeRejectTimeoutMs(timeoutMs?: number): number {
  return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
    ? Math.max(0, Math.floor(timeoutMs))
    : DEFAULT_UPGRADE_REJECT_TIMEOUT_MS
}

export interface UpgradeRejector {
  /**
   * Sends a raw HTTP rejection on an upgraded TCP socket outside `http.Server`'s
   * response machinery, absorbs late socket errors, drains pipelined input so
   * unread bytes never RST-truncate the reply, and force-destroys half-open peers
   * after the configured grace period or on `destroyAll()`.
   */
  reject(socket: Duplex, response: string): void
  /** Destroys every currently tracked rejecting socket and cancels their timers. */
  destroyAll(): void
  readonly size: number
}

/**
 * Tracks raw sockets rejected during HTTP `'upgrade'` handling. Once Node's HTTP
 * server emits `'upgrade'` it stops tracking the socket, so neither `server.close()`
 * nor `server.closeAllConnections()` will ever reclaim it.
 */
export function createUpgradeRejector(timeoutMs?: number): UpgradeRejector {
  const destroyMs = normalizeUpgradeRejectTimeoutMs(timeoutMs)
  const tracked = new Map<Duplex, () => void>()

  const reject = (socket: Duplex, response: string): void => {
    rejectUpgradeSocket(socket, response, tracked, destroyMs)
  }

  const destroyAll = (): void => {
    for (const [socket, cleanup] of [...tracked.entries()]) {
      cleanup()
      try { socket.destroy() } catch {}
    }
  }

  return {
    reject,
    destroyAll,
    get size(): number { return tracked.size },
  }
}

export function rejectUpgradeSocket(
  socket: Duplex,
  response: string,
  tracked?: Map<Duplex, () => void>,
  timeoutMs?: number,
): void {
  if (socket.destroyed || socket.closed) return
  if (tracked?.has(socket)) return

  const destroyMs = normalizeUpgradeRejectTimeoutMs(timeoutMs)
  // Attach before writing so a peer reset/EPIPE (or a follow-up error emitted
  // during destroy) never surfaces as an uncaught `'error'` event on the raw socket.
  const detachError = (): void => { socket.off?.('error', noopError) }
  socket.on('error', noopError)
  socket.once('close', detachError)

  let cleaned = false
  let destroyTimer: ReturnType<typeof setTimeout> | undefined
  const onClose = (): void => { cleanup() }
  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    if (destroyTimer !== undefined) {
      clearTimeout(destroyTimer)
      destroyTimer = undefined
    }
    tracked?.delete(socket)
    socket.off?.('close', onClose)
  }

  tracked?.set(socket, cleanup)
  socket.once('close', onClose)
  destroyTimer = setTimeout(() => {
    cleanup()
    try { socket.destroy() } catch {}
  }, destroyMs)
  destroyTimer.unref?.()

  if (socket.writableEnded) {
    cleanup()
    try { socket.destroy() } catch {}
    return
  }

  try {
    // socket.end() only sends FIN on the write half; a well-behaved peer answers FIN
    // and the socket closes within a round trip with the full reply already flushed.
    // resume() drains and discards anything the pipelining peer still sends so the
    // eventual close never carries unread receive bytes — closing with unread bytes
    // would emit a RST that can destroy the not-yet-read rejection reply in flight.
    socket.resume()
    socket.end(response)
  } catch {
    cleanup()
    try { socket.destroy() } catch {}
  }
}
