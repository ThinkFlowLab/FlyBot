// Cross-platform theme colors and token derivation, shared by the desktop team UI
// (ds-bot/src/client/themes.js) and the phone app (mobile/src/ui/tokens.ts). Pure
// data and color math only: no DOM, no Node APIs, no React, so Metro, React Native,
// react-native-web and Node all import it as is.
import { ACCENT_INKS, INKS, inkName, isHex, luminance } from './inks.js'
import { cleanTheme, contrast, USER_THEME } from './appearance.js'

// The five built-in themes: eight colors per mode. Desktop-only extras (the serif
// reply stylesheet of the Fei theme) are layered on in client/themes.js, so this
// module stays free of web font plumbing.
export const BUILT_IN_THEMES = {
  deepseek: {
    label: 'DeepSeek',
    light: { bg: '#fcfcfc', sidebar: '#f7f7f7', bubble: '#eeeeee', card: '#ffffff', text: '#141414', user: '#070707', userText: '#fcfcfc', accent: '#4d6bfe' },
    dark: { bg: '#141414', sidebar: '#1b1b1b', bubble: '#262626', card: '#1f1f1f', text: '#f2f2f2', user: '#f2f2f2', userText: '#141414', accent: '#4d6bfe' },
  },
  mono: {
    label: 'Mono',
    light: { bg: '#ffffff', sidebar: '#f9f9f9', bubble: '#f0f0f0', card: '#ffffff', text: '#0d0d0d', user: '#0d0d0d', userText: '#ffffff', accent: '#0d0d0d' },
    dark: { bg: '#0f0f0f', sidebar: '#171717', bubble: '#242424', card: '#1c1c1c', text: '#f4f4f4', user: '#f4f4f4', userText: '#0f0f0f', accent: '#f4f4f4' },
  },
  paper: {
    label: 'Paper',
    light: { bg: '#faf9f5', sidebar: '#f3f0e8', bubble: '#ebe7dc', card: '#ffffff', text: '#1f1e1b', user: '#2b2a26', userText: '#faf9f5', accent: '#d97757' },
    dark: { bg: '#1f1e1b', sidebar: '#262521', bubble: '#34322d', card: '#2a2925', text: '#f3f0e8', user: '#f3f0e8', userText: '#1f1e1b', accent: '#e08a6d' },
  },
  moonlight: {
    label: 'Moonlight',
    light: { bg: '#f7f9fc', sidebar: '#eef2f8', bubble: '#e5ebf5', card: '#ffffff', text: '#121826', user: '#1e3a8a', userText: '#ffffff', accent: '#1e86ff' },
    dark: { bg: '#0b1020', sidebar: '#10172a', bubble: '#1a2340', card: '#141c33', text: '#e8edf7', user: '#3b6fd8', userText: '#ffffff', accent: '#4f9dff' },
  },
  fei: {
    label: 'Fei',
    light: { bg: '#faf6ee', sidebar: '#f3ede2', bubble: '#efe8db', card: '#fdfbf7', text: '#211f1b', user: '#e2eeec', userText: '#163f46', accent: '#1e8294' },
    dark: { bg: '#1d1c19', sidebar: '#23221e', bubble: '#2d2b26', card: '#27251f', text: '#f2ede3', user: '#1f4a51', userText: '#e6f1f0', accent: '#3fa9ba' },
  },
}

// Text on the accent: prefer crisp white whenever it reads cleanly (>= 4.2:1, e.g.
// DeepSeek blue); fall back to near-black only on genuinely bright accents (such as
// Mono dark #f4f4f4). One rule for desktop and phone alike.
export const DARK_INK = '#141414'
export const accentInk = accent => (contrast('#ffffff', accent) >= 4.2
  ? '#ffffff'
  : (luminance(accent) + 0.05) ** 2 > 1.05 * (luminance(DARK_INK) + 0.05) ? DARK_INK : '#ffffff')

export const rgba = (hex, alpha) => `rgba(${[1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16)).join(',')},${alpha})`

// A preset accent is saved as its light value; in dark mode it takes the preset's
// dark value, as Bot names do, so Charcoal does not vanish on a dark background. A
// custom accent is the same in both modes. A preset is matched the way Settings marks it.
export const darkAccent = (accent) => {
  const ink = ACCENT_INKS.find(id => INKS[id][0] === accent)
  return ink === undefined ? accent : INKS[ink][1]
}

/** The accent a mode shows: the team's accent when one is picked, else the theme's. */
export const accentIn = (theme, modeName, accent) => (modeName === 'dark' ? darkAccent(accent) : accent) ?? theme[modeName].accent

// A Bot's color as names and marks draw it, the desktop's rule (shared/inks.js): a
// named ink has a light and a dark value, a renamed legacy id (kimi, zai, …) resolves
// to its new name first, a #rrggbb color is used as is, and anything unknown is gray.
/**
 * @param {string | undefined} color
 * @param {boolean} dark
 * @param {string} [fallback] - the ink for an unset color
 * @returns {string}
 */
export function resolveInkColor(color, dark, fallback = 'gray') {
  if (color === undefined) return INKS[inkName(fallback)][dark ? 1 : 0]
  if (isHex(color)) return color
  return INKS[inkName(color)][dark ? 1 : 0]
}

/**
 * The logical palette tokens of one mode, before a platform renders them: the desktop
 * wraps them in `--bt-*` CSS variables (themes.js themeVars), the phone reads them as
 * its `Palette` (mobile tokens.ts). Values match themeVars one to one, minus the
 * var(--bt-skin-…) fallbacks the desktop adds for window backgrounds.
 * @param {object} mode - a theme's eight colors for one mode
 * @param {boolean} dark
 * @param {string} [accent] - the accent override; the mode's own accent by default
 */
export function derivePaletteTokens(mode, dark, accent = mode.accent) {
  return {
    ink: mode.text, ink2: rgba(mode.text, 0.6), ink3: rgba(mode.text, 0.36),
    bubble: mode.bubble, sidebar: mode.sidebar, main: mode.bg, card: mode.card,
    line: rgba(mode.text, 0.08), line2: rgba(mode.text, 0.15),
    hover: dark ? 'rgba(160,160,160,.12)' : 'rgba(119,119,119,.09)',
    active: dark ? 'rgba(160,160,160,.2)' : 'rgba(119,119,119,.17)',
    accent, accentInk: accentInk(accent),
    user: mode.user, userInk: mode.userText,
    tagBg: rgba(mode.text, dark ? 0.09 : 0.06), tagInk: rgba(mode.text, 0.58),
    // Warning text and icon: readable on the card in both modes (ui-standard 2.3).
    warn: dark ? '#f0b84a' : '#8a5a00',
  }
}

/**
 * The themes a team's prefs resolve to: the built-ins, plugin themes registered on
 * the client (`custom`, absent on the phone), then the team's own themes
 * (`prefs.themes`, ids `my-…`). A saved theme that no longer passes the rules is left
 * out, so it falls back to the default.
 * @param {object | undefined} prefs
 * @param {Record<string, object>} [custom]
 */
export function resolveThemes(prefs, custom = {}) {
  const own = {}
  for (const [id, theme] of Object.entries(prefs?.themes ?? {})) {
    if (!USER_THEME.test(id)) continue
    try { own[id] = { ...cleanTheme(theme), own: true } } catch { /* unusable: left out */ }
  }
  return { ...BUILT_IN_THEMES, ...custom, ...own }
}
