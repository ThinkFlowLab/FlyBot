// Stateful fake of the real `tailscale` CLI for the serve commands the bridge uses,
// mirroring Tailscale 1.92.5 semantics (cmd/tailscale/cli/serve_v2.go, ipn/serve.go):
//   - `serve status --json` prints the raw ServeConfig (or `null` when empty)
//   - `serve --bg --https=P --set-path=M <proxy>` upserts the handler at mount M and
//     marks TCP[P] as HTTPS web serving
//   - `serve --https=P --set-path=M off` removes ONLY mount M and errors when it does
//     not exist; the TCP entry is dropped once the last handler on the port is gone
export function makeFakeTailscale({ config = null, hostKey = 'desk.tail99.ts.net', failStatus = false } = {}) {
  const state = {
    config: config === null || config === undefined ? null : JSON.parse(JSON.stringify(config)),
    calls: [],
    failStatus,
  }
  const serveError = (message) => Object.assign(new Error(`tailscale serve: ${message}`), { stderr: `error: ${message}\n` })
  const execFileFn = async (bin, args) => {
    state.calls.push([bin, [...args]])
    if (args[0] !== 'serve') throw serveError(`unexpected command ${args.join(' ')}`)
    if (args[1] === 'status') {
      if (state.failStatus) throw serveError('failed to connect to local tailscaled')
      return { stdout: `${JSON.stringify(state.config)}\n`, stderr: '' }
    }
    const httpsFlag = args.find(a => a.startsWith('--https='))
    const port = httpsFlag ? Number(httpsFlag.slice('--https='.length)) : 443
    const setPath = args.find(a => a.startsWith('--set-path='))
    const key = `${hostKey}:${port}`
    if (args[args.length - 1] === 'off') {
      const handlers = state.config?.Web?.[key]?.Handlers
      // Real CLI: without --set-path the removal targets EVERY mount on the port;
      // with --set-path only that mount, erroring when it does not exist.
      const mounts = setPath === undefined
        ? Object.keys(handlers ?? {})
        : [setPath.slice('--set-path='.length)]
      if (mounts.length === 0 || (setPath !== undefined && handlers?.[mounts[0]] === undefined)) {
        throw serveError('failed to remove web serve: handler does not exist')
      }
      for (const m of mounts) delete handlers[m]
      if (Object.keys(handlers).length === 0) {
        delete state.config.Web[key]
        delete state.config.TCP[String(port)]
      }
      // Real RemoveWebHandler empties the maps entirely.
      if (state.config.Web && Object.keys(state.config.Web).length === 0) delete state.config.Web
      if (state.config.TCP && Object.keys(state.config.TCP).length === 0) delete state.config.TCP
      return { stdout: '', stderr: '' }
    }
    const mount = setPath ? setPath.slice('--set-path='.length) : '/'
    const target = args[args.length - 1]
    if (state.config === null) state.config = {}
    // Real Tailscale v1.92.5 `serve` clears AllowFunnel on that port (applyFunnel false).
    if (state.config.AllowFunnel) {
      delete state.config.AllowFunnel[key]
      if (Object.keys(state.config.AllowFunnel).length === 0) delete state.config.AllowFunnel
    }
    state.config.TCP = state.config.TCP ?? {}
    state.config.TCP[String(port)] = { HTTPS: true }
    state.config.Web = state.config.Web ?? {}
    state.config.Web[key] = state.config.Web[key] ?? { Handlers: {} }
    state.config.Web[key].Handlers = state.config.Web[key].Handlers ?? {}
    state.config.Web[key].Handlers[mount] = { Proxy: target }
    return { stdout: '', stderr: '' }
  }
  return { state, execFileFn }
}

export function serveCallsOnly(state) {
  return state.calls.map(([, args]) => args)
}

// Rejects every `serve --bg` write BEFORE tailscaled applies it (the write is
// genuinely refused: nothing was persisted), while status/off behave normally.
export function rejectServeWrites(execFileFn) {
  return async (bin, args) => {
    if (args.includes('--bg')) {
      throw Object.assign(new Error('tailscale serve: access denied'), { stderr: 'error: access denied\n' })
    }
    return execFileFn(bin, args)
  }
}

// Applies the write in tailscaled first, then reports a timeout — the partial-write
// window where the CLI failed but the route exists.
export function timeoutAfterServeWrites(execFileFn) {
  return async (bin, args) => {
    const result = await execFileFn(bin, args)
    if (args.includes('--bg')) throw new Error('ETIMEDOUT waiting for tailscale CLI')
    return result
  }
}
