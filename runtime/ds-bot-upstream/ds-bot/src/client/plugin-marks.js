// Brand marks and clean domain metadata for DS Bot's Plugins panel.
// All built-in marks are original DS Bot artwork.
// Marks render in calm grayscale when inactive and bloom into full color on
// activation, matching Connectors (connectors-page.js).
import { createElement as h } from 'react'
import { isExternalBrowserPlugin } from './browser-plugin-mode.js'

const svg = (...kids) => h('svg', { width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true }, ...kids)

// Bot Browser: clean browser frame with a crisp interactive pointer cursor.
const BotBrowserMark = () => svg(
  h('rect', { x: 2.5, y: 4, width: 19, height: 16, rx: 3.2, stroke: '#2563EB', strokeWidth: 1.6 }),
  h('path', { d: 'M2.5 8.5h19', stroke: '#3B82F6', strokeWidth: 1.4 }),
  h('circle', { cx: 5.4, cy: 6.3, r: 0.85, fill: '#3B82F6' }),
  h('circle', { cx: 7.9, cy: 6.3, r: 0.85, fill: '#60A5FA' }),
  h('path', {
    d: 'M10.2 11.1 16.4 13.7l-2.6.8-.9 2.6-2.7-6Z',
    fill: '#10B981',
    stroke: '#059669',
    strokeWidth: 1.15,
    strokeLinejoin: 'round',
  }),
)

// Read-only Browser: clean browser frame with a quiet cobalt viewing eye.
const ReadonlyBrowserMark = () => svg(
  h('rect', { x: 2.5, y: 4, width: 19, height: 16, rx: 3.2, stroke: '#3B82F6', strokeWidth: 1.6 }),
  h('path', { d: 'M2.5 8.5h19', stroke: '#3B82F6', strokeWidth: 1.4 }),
  h('path', { d: 'M6.8 14.3c1.25-1.9 3.15-2.85 5.2-2.85s3.95.95 5.2 2.85c-1.25 1.9-3.15 2.85-5.2 2.85s-3.95-.95-5.2-2.85Z', stroke: '#2563EB', strokeWidth: 1.5, strokeLinejoin: 'round' }),
  h('circle', { cx: 12, cy: 14.3, r: 1.5, fill: '#2563EB' }),
)

// Clean restrained fallback marks for non-browser / custom plugins.
const CustomBrowserMark = () => svg(
  h('circle', { cx: 12, cy: 12, r: 8.5, stroke: '#3B82F6', strokeWidth: 1.6 }),
  h('path', { d: 'M3.8 12h16.4M12 3.5c2.4 2.3 3.7 5.2 3.7 8.5s-1.3 6.2-3.7 8.5c-2.4-2.3-3.7-5.2-3.7-8.5s1.3-6.2 3.7-8.5Z', stroke: '#3B82F6', strokeWidth: 1.4 }),
)

const ProtocolMark = () => svg(
  h('path', { d: 'M5.5 9h13M14.8 5.8 18.5 9l-3.7 3.2', stroke: '#4F46E5', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  h('path', { d: 'M18.5 15h-13M9.2 11.8 5.5 15l3.7 3.2', stroke: '#0EA5E9', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round' }),
)

const TeamMark = () => svg(
  h('path', { d: 'M12 6.8 6.8 16h10.4L12 6.8Z', stroke: '#10B981', strokeWidth: 1.5, strokeLinejoin: 'round' }),
  h('circle', { cx: 12, cy: 6.5, r: 2.2, fill: '#6366F1' }),
  h('circle', { cx: 6.8, cy: 16.2, r: 2.1, fill: '#10B981' }),
  h('circle', { cx: 17.2, cy: 16.2, r: 2.1, fill: '#3B82F6' }),
)

const DevCodeMark = () => svg(
  h('path', { d: 'M8.5 8 4.5 12l4 4M15.5 8l4 4-4 4', stroke: '#4F46E5', strokeWidth: 1.85, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  h('path', { d: 'M13.4 6.5 10.6 17.5', stroke: '#0EA5E9', strokeWidth: 1.7, strokeLinecap: 'round' }),
)

const TerminalMark = () => svg(
  h('rect', { x: 3, y: 4.5, width: 18, height: 15, rx: 3.2, stroke: '#0D9488', strokeWidth: 1.6 }),
  h('path', { d: 'M7.2 9.8 10.2 12.2 7.2 14.6', stroke: '#0D9488', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  h('path', { d: 'M12 14.8h4.5', stroke: '#64748B', strokeWidth: 1.7, strokeLinecap: 'round' }),
)

const GenericMcpMark = () => svg(
  h('path', { d: 'M7.5 15.2 12 10.7l4.5 4.5M12 10.7V6.5', stroke: '#7C3AED', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  h('circle', { cx: 12, cy: 6, r: 1.9, fill: '#0EA5E9' }),
  h('circle', { cx: 7.5, cy: 15.8, r: 2, fill: '#7C3AED' }),
  h('circle', { cx: 16.5, cy: 15.8, r: 2, fill: '#7C3AED' }),
)

const ModularPluginMark = () => svg(
  h('path', { d: 'M12 4.6 18.4 8.3v7.4L12 19.4l-6.4-3.7V8.3L12 4.6Z', stroke: '#6366F1', strokeWidth: 1.6, strokeLinejoin: 'round' }),
  h('path', { d: 'M12 12v7.4M5.6 8.3 12 12l6.4-3.7', stroke: '#6366F1', strokeWidth: 1.4, strokeLinejoin: 'round' }),
)

export const ExtensionsClusterMark = ModularPluginMark

const PLUGIN_MARKS = {
  'builtin:bot-browser': BotBrowserMark,
  'builtin:readonly': ReadonlyBrowserMark,
}

const DOMAIN_HINT_RULES = [
  [/(?:^|[-_:/\s])(acp|protocol|rpc|bridge)(?:$|[-_:/\s])/i, ProtocolMark],
  [/(?:^|[-_:/\s])(team|swarm|multi[-_]?agent|agents?)(?:$|[-_:/\s])/i, TeamMark],
  [/(?:^|[-_:/\s])(dev|debug|diag|devtools|developer|inspect)(?:$|[-_:/\s])/i, DevCodeMark],
  [/(?:^|[-_:/\s])(headless|cli|shell|daemon|runtime|terminal)(?:$|[-_:/\s])/i, TerminalMark],
]

function hashHue(id) {
  let hash = 0
  for (const ch of String(id ?? 'plugin')) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return hash % 360
}

export function PluginMark({ plugin }) {
  if (!plugin) return null
  const Known = PLUGIN_MARKS[plugin.id]
  const trustedKnown = Known && (
    String(plugin.id ?? '').startsWith('builtin:')
    || (!plugin.custom && (plugin.verified === true || plugin.sourceId === 'official' || plugin.sourceId === 'bundled'))
  )
  if (trustedKnown) return h(Known)
  if (plugin.custom) {
    const letter = String(plugin.name || plugin.id || '?').trim().slice(0, 1).toUpperCase()
    return h('span', { className: 'bt-plg-mono', style: { '--bt-hue': hashHue(plugin.id) }, 'aria-hidden': true }, letter)
  }
  if (plugin.slot === 'browser' || plugin.category === 'browser') return h(CustomBrowserMark)
  const text = [plugin.id, plugin.packageName, plugin.name, ...(plugin.tags ?? [])].filter(Boolean).join(' ')
  for (const [re, Mark] of DOMAIN_HINT_RULES) {
    if (re.test(text)) return h(Mark)
  }
  if (plugin.kind === 'mcp') return h(GenericMcpMark)
  return h(ModularPluginMark)
}

const BROWSER_META = {
  'builtin:bot-browser': {
    url: 'browser://bot-browser',
    traits: ['Sidebar browser', 'Click & forms', 'Screenshots'],
  },
  'builtin:readonly': {
    url: 'browser://readonly',
    traits: ['Sidebar browser', 'Read current page', 'Zero writes'],
  },
}

export function browserMetaFor(plugin) {
  if (!plugin) return { url: 'browser://none', traits: [] }
  const isExternal = isExternalBrowserPlugin(plugin)
  const surfaceTrait = isExternal ? 'External window' : 'Sidebar browser'
  const known = BROWSER_META[plugin.id]
  if (known) {
    const rest = known.traits.filter(tr => tr !== 'External window' && tr !== 'Sidebar browser')
    return { url: known.url, traits: [surfaceTrait, ...rest] }
  }
  const slug = String(plugin.id || 'custom').replace(/^(builtin|dsh|mcp|provider):/, '').replace(/[^a-z0-9._-]+/gi, '-').toLowerCase()
  return {
    url: `browser://${slug || 'custom'}`,
    traits: plugin.kind === 'mcp' ? [surfaceTrait, 'Standard MCP'] : [surfaceTrait, 'Browser slot'],
  }
}
