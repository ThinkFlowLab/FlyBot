// Pure-JS stylesheet aggregator for Deep View in DS Bot.
// Safe to import in Node build scripts (e.g. app/vite.config.js extractEagerCss)
// without pulling React or heavy chart/diagram runtime dependencies.
import { themeStyles } from './react/theme-styles.js'
import { viewStyles } from './react/view-styles.js'
import { richStyles } from './react/rich-styles.js'
import { mathStyles } from './react/math-styles.js'
import { vendorCss } from './react/vendor-css.generated.js'

const TOKEN_BRIDGE_CSS = `
.dvui-root {
  --dsw-alias-label-primary: var(--bt-ink, var(--dv-ink, #171717));
  --dsw-alias-label-secondary: var(--bt-ink-2, var(--dv-ink-2, #6b7280));
  --dsw-alias-label-tertiary: var(--bt-ink-3, var(--dv-ink-3, #9ca3af));
  --dsw-alias-label-dimmed: var(--bt-ink-3, var(--dv-ink-3, #9ca3af));
  --dsw-alias-label-error: var(--bt-danger, var(--dv-danger, #e11d48));
  --dsw-alias-label-primary-inverted: var(--bt-accent-ink, var(--dv-accent-ink, #fff));
  --dsw-alias-label-primary-foreground: var(--bt-accent-ink, var(--dv-accent-ink, #fff));
  --dsw-alias-bg-base: var(--bt-main, var(--dv-main, #ffffff));
  --dsw-alias-bg-layer-1: var(--bt-card, var(--dv-card, #ffffff));
  --dsw-alias-bg-layer-2: var(--bt-hover, var(--dv-hover, #f5f5f5));
  --dsw-alias-bg-layer-3: var(--bt-line-2, var(--dv-line-2, rgba(0,0,0,.14)));
  --dsw-alias-border-l1: var(--bt-line, var(--dv-line, rgba(0,0,0,.08)));
  --dsw-alias-border-l2: var(--bt-line-2, var(--dv-line-2, rgba(0,0,0,.14)));
  --dsw-alias-border-l3: var(--bt-line-2, var(--dv-line-2, rgba(0,0,0,.2)));
  --dsw-alias-border-l4: var(--bt-ink-3, var(--dv-ink-3, rgba(0,0,0,.35)));
  --dsw-alias-interactive-bg-hover: var(--bt-hover, var(--dv-hover, rgba(0,0,0,.05)));
  --dsw-alias-interactive-bg-active: var(--bt-active, var(--dv-active, rgba(0,0,0,.09)));
  --dsw-alias-state-business-primary: var(--bt-accent, var(--dv-accent, #2563eb));
  --dsw-alias-state-success-primary: var(--bt-green, var(--dv-green, #059669));
  --dsw-alias-state-warn-primary: var(--bt-star, var(--dv-star, #d97706));
  --dsw-alias-state-error-primary: var(--bt-danger, var(--dv-danger, #e11d48));
  --dsw-alias-link: var(--bt-accent, var(--dv-accent, #2563eb));
  --dsw-radius-sm: 6px;
  --dsw-radius-md: 10px;
  --dsw-radius-lg: 14px;
  --dsw-focus-ring-width: 2px;
  --dsw-focus-ring-color: var(--bt-accent, var(--dv-accent, #2563eb));
  --dsw-elevation-soft: 0 1px 2px rgba(20,20,20,.08);
  --dsw-elevation-panel: 0 8px 24px rgba(15,23,42,.12), 0 0 0 .5px var(--bt-line-2, var(--dv-line-2, rgba(0,0,0,.12)));
  --dsw-elevation-prominent: 0 14px 36px rgba(15,23,42,.16), 0 0 0 .5px var(--bt-line-2, var(--dv-line-2, rgba(0,0,0,.14)));
  --dsw-elevation-stroke: 0 1px 3px rgba(20,20,20,.04), inset 0 0 0 1px var(--bt-q-edge, var(--dv-line-2, rgba(0,0,0,.1)));
  --dsw-menu-surface-fill: var(--bt-main, var(--dv-main, #ffffff));
  --dsw-menu-backdrop-filter: none;
}
body[data-ds-dark-theme] .dvui-root {
  color-scheme: dark;
  --dvui-accent-fg:#60a5fa; --dvui-accent-bg:rgba(30,58,138,.6); --dvui-accent-border:#1d4ed8; --dvui-accent-glow:rgba(59,130,246,.7);
  --dvui-good-fg:#34d399; --dvui-good-bg:rgba(6,78,59,.6); --dvui-good-border:#047857; --dvui-good-glow:rgba(16,185,129,.7);
  --dvui-warn-fg:#fbbf24; --dvui-warn-bg:rgba(120,53,15,.6); --dvui-warn-border:#b45309; --dvui-warn-glow:rgba(245,158,11,.7);
  --dvui-bad-fg:#fb7185; --dvui-bad-bg:rgba(136,19,55,.6); --dvui-bad-border:#be123c; --dvui-bad-glow:rgba(244,63,94,.7);
  --dvui-info-fg:#38bdf8; --dvui-info-bg:rgba(12,74,110,.6); --dvui-info-border:#0369a1; --dvui-info-glow:rgba(14,165,233,.7);
  --dvui-neutral-fg:#94a3b8; --dvui-neutral-bg:rgba(15,23,42,.6); --dvui-neutral-border:#334155; --dvui-neutral-glow:rgba(100,116,139,.7);
  --dvui-chart-1:#60a5fa; --dvui-chart-2:#34d399; --dvui-chart-3:#a78bfa; --dvui-chart-4:#fbbf24;
  --dvui-chart-5:#22d3ee; --dvui-chart-6:#f472b6; --dvui-chart-7:#a3e635; --dvui-chart-8:#e879f9;
  --dvui-shadow-soft:rgba(0,0,0,.32); --dvui-shadow-lift:rgba(0,0,0,.36); --dvui-shadow-line:rgba(255,255,255,.04); --dvui-shadow-inner:rgba(255,255,255,.06);
}
`

// Preserved DS Bot carrier styles for show_view form/confirm/html/menu integration.
const COMPAT_CSS = `
.dv-q-badge{flex:none;height:20px;padding:0 7px;border-radius:999px;border:1px dotted var(--dv-line-2);color:var(--dv-ink-2);font-size:12px;line-height:18px;box-sizing:border-box;display:inline-flex;align-items:center}
.dv-q-field{flex:1 1 0;min-width:0;display:flex;box-sizing:border-box;min-height:32px;padding:5px 11px;border-radius:8px;border:.5px solid var(--dv-line-2);background:none;cursor:text;transition:border-color .12s ease}
.dv-q-field:focus-within{border-color:color-mix(in srgb,var(--dv-ink) 30%,transparent)}
.dv-q-input{flex:1;width:100%;min-width:0;max-height:120px;margin:0;padding:0;border:0;outline:none;background:transparent;color:var(--dv-ink);font:inherit;font-size:14px;line-height:20px;resize:none;overflow-y:hidden;white-space:pre-wrap;overflow-wrap:anywhere}
.dv-q-input::placeholder{color:var(--dv-ink-3)}
.dv-q-submit,.dv-q-btn{flex:none;height:34px;padding:0 14px;border:0;border-radius:999px;font:inherit;font-size:13px;font-weight:500;cursor:pointer;transition:opacity .12s ease,background-color .12s ease}
.dv-q-submit{background:var(--dv-accent);color:var(--dv-accent-ink,#fff)}
.dv-q-submit:hover:not(:disabled){opacity:.86}
.dv-q-submit:disabled{opacity:.4;cursor:default}
.dv-q-btn{background:var(--dv-hover);color:var(--dv-ink)}
.dv-q-btn:hover:not(:disabled){background:var(--dv-active)}
.dv-q-btn:disabled{opacity:.4;cursor:default}
.dv-q-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px}
.dv-q-foot-start{margin-right:auto;display:flex;align-items:center}
.dv-widget-form{display:flex;flex-direction:column;gap:8px;margin:0}
.dv-widget-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.dv-widget-field-label{font-size:12px;line-height:16px;color:var(--dv-ink-2)}
.dv-widget-field .dv-q-field:has(.dv-q-input:disabled){cursor:default;opacity:.75}
.dv-widget-field[data-inline]{flex-direction:row;align-items:center;gap:12px;padding:7px 0;border-bottom:.5px solid var(--dv-line)}
.dv-widget-field[data-inline] .dv-widget-field-label{flex:none;min-width:44px;font-size:13px;line-height:20px}
.dv-widget-field[data-inline] .dv-q-field{border:0;border-radius:0;padding:0;min-height:20px;background:none}
.dv-widget-field[data-inline][data-readonly] .dv-q-input{color:var(--dv-ink-2);cursor:default}
.dv-widget-field[data-heading] .dv-q-field{border:0;border-radius:0;padding:2px 0;min-height:24px;background:none}
.dv-widget-field[data-heading] .dv-q-input{font-size:16px;line-height:22px;font-weight:600}
.dv-widget-field[data-multiline]:not(:has(.dv-widget-field-label)) .dv-q-field{border:0;border-radius:0;padding:4px 0;background:none}
.dv-q-textarea{max-height:240px;overflow-y:auto;line-height:22px}
.dv-menu{position:fixed;pointer-events:auto;z-index:60;min-width:200px;padding:6px;border-radius:12px;background:var(--dv-main);border:.5px solid var(--dv-line-2);box-shadow:0 10px 20px -3px rgba(0,0,0,.1),0 4px 6px -4px rgba(0,0,0,.1),0 0 0 1px rgba(228,228,228,.04);display:flex;flex-direction:column;gap:2px;box-sizing:border-box}
.dv-menu.dv-view-menu{position:absolute;top:32px;right:0;z-index:20;min-width:180px}
.dv-menu button{display:flex;align-items:center;gap:8px;width:100%;min-height:30px;text-align:left;border:0;background:none;border-radius:6px;padding:6px 8px;font:inherit;font-size:13px;line-height:18px;color:var(--dv-ink);cursor:pointer;box-sizing:border-box}
.dv-menu button:hover{background:var(--dv-hover)}
.dv-menu button svg{flex:none;width:16px;height:16px;margin:0 1px}
.dv-menu-sep{height:.5px;flex:none;background:var(--dv-line-2);margin:4px 8px}
.dv-view-menu-label{padding:2px 8px;font-size:11px;line-height:14px;color:var(--dv-ink-3);white-space:nowrap}
.dv-view-tools{position:relative;flex:none;align-self:flex-start;opacity:0;transition:opacity .12s ease}
.dv-view-tools:focus-within,.dv-view-tools[data-open]{opacity:1}
@media (hover:none){.dv-view-tools{opacity:1}}
.dv-view-more{width:28px;height:28px;padding:0;border:0;border-radius:50%;background:none;color:var(--dv-ink-2);display:flex;align-items:center;justify-content:center;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.dv-view-more:hover,.dv-view-tools[data-open] .dv-view-more{background:var(--dv-hover);color:var(--dv-ink)}
.dv-view-more:focus-visible{outline:2px solid var(--dv-accent);outline-offset:1px}
.dv-view-more svg{width:16px;height:16px}
.dv-view-body{min-width:0}
.dv-html,.dv-view-frame{display:block;width:100%;border:0;border-radius:10px;background:transparent}
.dv-view-frame-stopped{margin:0;font-size:13px;line-height:18px;color:var(--dv-ink-2)}
`

export const DEEP_VIEW_CSS = [
  themeStyles,
  TOKEN_BRIDGE_CSS,
  viewStyles,
  richStyles,
  mathStyles,
  vendorCss,
  COMPAT_CSS,
].join('\n')
