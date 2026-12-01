import { useEffect, useState } from 'react'
import { call } from './api.js'

const batches = new Map()

function request(sessionId, seq) {
  let batch = batches.get(sessionId)
  if (batch === undefined) {
    batch = new Map()
    batches.set(sessionId, batch)
    const pending = batch
    queueMicrotask(() => {
      batches.delete(sessionId)
      const seqs = [...pending.keys()]
      for (let at = 0; at < seqs.length; at += 64) {
        const group = seqs.slice(at, at + 64)
        void call('session-mentions', { sessionId, seqs: group }).catch(() => undefined).then(records => {
          for (const key of group) for (const done of pending.get(key)) done(records?.[key])
        })
      }
    })
  }
  return new Promise(resolve => {
    const listeners = batch.get(seq) ?? []
    listeners.push(resolve)
    batch.set(seq, listeners)
  })
}

export function useSessionMentions(sessionId, seq) {
  const [read, setRead] = useState()
  useEffect(() => {
    if (!sessionId || !Number.isSafeInteger(seq)) return undefined
    let current = true
    void request(sessionId, seq).then(refs => { if (current) setRead({ sessionId, seq, refs }) })
    return () => { current = false }
  }, [sessionId, seq])
  return read?.sessionId === sessionId && read?.seq === seq ? read?.refs : undefined
}
