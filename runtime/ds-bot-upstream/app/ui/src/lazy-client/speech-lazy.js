// Desktop-only lazy wrapper for speech.js: defers loading WAV encoding and audio-capture
// helpers until dictation or voice preparation is actually invoked.
import { createChunkLoader } from '../retryable-lazy.js'

const baseLoadSpeech = createChunkLoader(
  () => import('../../../../ds-bot/src/client/speech.js'),
  /\/speech(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let loadedMod = null
let inFlight = null
let attempt = 0

const loadSpeech = () => {
  if (loadedMod !== null) return Promise.resolve(loadedMod)
  if (inFlight !== null) return inFlight
  const currentAttempt = attempt
  inFlight = baseLoadSpeech(currentAttempt).then(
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

export const speechCatalog = async (...args) => (await loadSpeech()).speechCatalog(...args)
export const requestPreparation = async (...args) => {
  try {
    return await (await loadSpeech()).requestPreparation(...args)
  } catch {
    return false
  }
}
export const openCapture = async (...args) => (await loadSpeech()).openCapture(...args)
export const transcribeWave = async (...args) => (await loadSpeech()).transcribeWave(...args)
