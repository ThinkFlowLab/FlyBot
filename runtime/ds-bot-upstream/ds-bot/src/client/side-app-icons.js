// Icons used only by lazy-loaded Side App views and cards (kept out of icons.js so cold start stays lean).
import { createElement as h } from 'react'

const lineIcon = paths => function SideAppIcon() {
  return h('svg', { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    paths.map((d, index) => h('path', { key: index, d })))
}

export const CanvasIcon = lineIcon(['M4 6.5V5a1 1 0 0 1 1-1h1.5', 'M13.5 4H15a1 1 0 0 1 1 1v1.5', 'M16 13.5V15a1 1 0 0 1-1 1h-1.5', 'M6.5 16H5a1 1 0 0 1-1-1v-1.5', 'M7.5 12.5l2-2.5 1.5 1.5 1.5-2.5'])
export const ReaderIcon = lineIcon(['M10 6.2C8.6 5 6.6 4.6 4 4.8v9.4c2.6-.2 4.6.2 6 1.4', 'M10 6.2c1.4-1.2 3.4-1.6 6-1.4v9.4c-2.6-.2-4.6.2-6 1.4z', 'M10 6.2v9.4'])
