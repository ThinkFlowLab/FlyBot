type CloseableSocket = {
  readonly readyState: number
  close(code?: number, reason?: string): void
  terminate?: () => void
  once?: (...args: any[]) => unknown
  addEventListener?: (...args: any[]) => unknown
  removeEventListener?: (...args: any[]) => unknown
}

type CloseState = {
  closing: boolean
  timer?: ReturnType<typeof setTimeout>
}

const closeStates = new WeakMap<CloseableSocket, CloseState>()

/**
 * Starts one close handshake and gives it a hard deadline when the socket exposes
 * a terminate primitive. Repeated calls are no-ops, and a normal close cancels the deadline.
 */
export function closeSocketWithHardDeadline(socket: CloseableSocket, code: number, reason: string, timeoutMs: number): void {
  let state = closeStates.get(socket)
  if (state?.closing === true) return
  state = { closing: true }
  closeStates.set(socket, state)

  const finish = (): void => {
    const current = closeStates.get(socket)
    if (current !== state) return
    closeStates.delete(socket)
    if (current.timer !== undefined) clearTimeout(current.timer)
    socket.removeEventListener?.('close', finish)
  }

  if (typeof socket.once === 'function') socket.once('close', finish)
  else socket.addEventListener?.('close', finish, { once: true })

  try {
    if (socket.readyState >= 3) {
      finish()
      return
    }
    if (socket.readyState <= 1) socket.close(code, reason.slice(0, 120))
    state.timer = setTimeout(() => {
      try { socket.terminate?.() } catch {}
      finish()
    }, timeoutMs)
    ;(state.timer as { unref?: () => void }).unref?.()
  } catch {
    try { socket.terminate?.() } catch {}
    finish()
  }
}
