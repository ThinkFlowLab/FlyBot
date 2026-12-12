// Desktop-only eager shim for feedback.js: keeps lightweight ErrorToast inline
// (so toast notifications never suspend or crash the app on chunk load failure)
// while leaving FeedbackPage + diagnostics lazy in settings-pages-lazy.js.
export { ErrorToast } from '../../../../ds-bot/src/client/error-toast.js'
