// The team's spring physics as plain numbers, shared by the desktop (client/motion.js
// springEasing) and the phone (mobile tokens.ts as Reanimated configs). Stiffness is
// ω², damping 2ζω at mass 1: ω=20 ζ=0.78 reshapes surfaces, ω=30 ζ=0.8 answers a press.
export const SPRINGS = {
  shape: { stiffness: 400, damping: 31.2 },
  tap: { stiffness: 900, damping: 48 },
  list: { stiffness: 484, damping: 35.2 },
  stretch: { stiffness: 320, damping: 20 },
  pop: { stiffness: 500, damping: 22 },
  // A thumb's two edges: the front runs the fast spring (ω=28), the back the slower
  // one (ω=17), so the thumb stretches into the move and settles behind it.
  lead: { stiffness: 784, damping: 48.2 },
  trail: { stiffness: 289, damping: 29.2 },
  // Critically damped layout glide (ω≈31.6, ζ=1) for sidebar row reordering.
  glide: { stiffness: 1000, damping: 63 },
  // Critically damped pane slide (ω=28, ζ=1, zero overshoot) for bounded edge surfaces.
  slide: { stiffness: 784, damping: 56 },
}

/**
 * One spring as a Reanimated config: mass 1, stiffness ω², damping 2ζω. Rounded to
 * micro-precision so exact inputs (ω=20, ζ=0.78) yield the exact shared numbers.
 * @param {number} w - angular frequency ω
 * @param {number} z - damping ratio ζ
 */
const micro = value => Math.round(value * 1e6) / 1e6
export const springOf = (w, z) => ({ mass: 1, stiffness: micro(w * w), damping: micro(2 * z * w) })
