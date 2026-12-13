// Desktop-only lazy wrapper for upload.js: defers loading binary XHR attachment upload
// logic until the user actually attaches a file or image.
import { createChunkLoader } from '../retryable-lazy.js'

const baseLoadUpload = createChunkLoader(
  () => import('../upload.js'),
  /\/upload(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let loadedMod = null
let inFlight = null
let attempt = 0

const loadUpload = () => {
  if (loadedMod !== null) return Promise.resolve(loadedMod)
  if (inFlight !== null) return inFlight
  const currentAttempt = attempt
  inFlight = baseLoadUpload(currentAttempt).then(
    (mod) => {
      loadedMod = mod
      inFlight = null
      return mod
    },
    (err) => {
      inFlight = null
      attempt = currentAttempt + 1
      throw err
    },
  )
  return inFlight
}

export const uploadAttachment = async (...args) => (await loadUpload()).uploadAttachment(...args)
