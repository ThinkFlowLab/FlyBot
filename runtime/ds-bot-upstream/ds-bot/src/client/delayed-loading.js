import { useEffect, useState } from 'react'

export function DelayedLoading({ children }) {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 150)
    return () => clearTimeout(timer)
  }, [])
  return ready ? children : null
}
