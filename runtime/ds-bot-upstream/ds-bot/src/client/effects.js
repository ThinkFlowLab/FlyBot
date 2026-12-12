// The interface motion level (Settings → Appearance), with the system's reduced-motion
// request: `off` holds everything still, `reduced` keeps only short one-shot moves. No
// React here, so the avatar's live layer (avatar/live.js) shares it.
export const effectsTier = () => {
  const tier = typeof document === 'undefined' ? undefined : (document.body?.dataset?.btEffects || document.documentElement?.dataset?.btEffects)
  return tier === 'reduced' || tier === 'off' ? tier : 'full'
}
export const systemReducedMotion = () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
export const reducedMotion = () => effectsTier() === 'off' || systemReducedMotion()
export const reducedEffects = () => effectsTier() !== 'full' || systemReducedMotion()
// A page whose code is still loading marks its placeholder with this attribute; the old
// page waits for it, so a Settings view transition lands on the page and not on the placeholder.
export const PAGE_LOADING = 'data-page-loading'
