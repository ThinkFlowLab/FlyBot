const richStyles = `
.dvui-root .dvui-flow { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dvui-root .dvui-flow-canvas { min-width: 0; overflow: hidden; border: .5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-base); }
.dvui-root .dvui-flow-canvas .react-flow,.dvui-root .dvui-flow-canvas .react-flow.dark {
  --xy-edge-stroke-default: var(--dsw-alias-border-l4);
  --xy-edge-stroke-selected-default: var(--dsw-alias-state-business-primary);
  --xy-attribution-background-color-default: var(--dsw-alias-bg-base);
  --xy-minimap-background-color-default: var(--dsw-alias-bg-layer-1);
  --xy-minimap-mask-background-color-default: var(--dsw-alias-bg-layer-2);
  --xy-minimap-mask-stroke-color-default: var(--dsw-alias-border-l2);
  --xy-minimap-node-background-color-default: var(--dsw-alias-border-l3);
  --xy-background-pattern-dots-color-default: var(--dsw-alias-border-l2);
  --xy-node-color-default: var(--dsw-alias-label-primary);
  --xy-node-border-default: .5px solid var(--dsw-alias-border-l3);
  --xy-node-background-color-default: var(--dsw-alias-bg-layer-1);
  --xy-node-border-radius-default: var(--dsw-radius-md);
  --xy-handle-background-color-default: var(--dsw-alias-border-l2);
  --xy-handle-border-color-default: var(--dsw-alias-border-l2);
  --xy-controls-button-background-color-default: var(--dsw-alias-bg-layer-1);
  --xy-controls-button-background-color-hover-default: var(--dsw-alias-interactive-bg-hover);
  --xy-controls-button-color-default: var(--dsw-alias-label-secondary);
  --xy-controls-button-border-color-default: var(--dsw-alias-border-l2);
  --xy-edge-label-background-color-default: var(--dsw-alias-bg-layer-2);
  --xy-edge-label-color-default: var(--dsw-alias-label-secondary);
  color: var(--dsw-alias-label-primary);
}
.dvui-root .dvui-flow-canvas .react-flow__node { min-width: 124px; max-width: 216px; width: auto; font-family: inherit; box-shadow: var(--dsw-elevation-soft); }
.dvui-root .dvui-flow-canvas .react-flow__node.selected { border-color: var(--dsw-alias-state-business-primary); box-shadow: var(--dsw-elevation-panel); }
.dvui-root .dvui-flow-canvas .react-flow__handle { width: 1px; height: 1px; min-width: 0; min-height: 0; opacity: 0; pointer-events: none; }
.dvui-root .dvui-flow-canvas .react-flow__node.dvui-flow-group { min-width: 0; max-width: none; width: auto; box-shadow: none; background: transparent; border: 0; padding: 0; }
.dvui-root .dvui-flow-group-box { position: relative; width: 100%; height: 100%; box-sizing: border-box; border: .5px dashed var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); pointer-events: none; }
.dvui-root .dvui-flow-group-label { position: absolute; top: 4px; left: 10px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-flow-node-body { display: flex; flex-direction: column; gap: 3px; padding: 9px 14px; border-radius: var(--dsw-radius-md); }
.dvui-root .dvui-flow-node-label { font-size: 13px; line-height: 18px; font-weight: 600; overflow-wrap: anywhere; }
.dvui-root .dvui-flow-node-detail { font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dvui-root .dvui-flow-ask { display: flex; margin-top: 2px; }
@media (hover: hover) { .dvui-root .dvui-flow-node-body:not(:hover):not(:focus-within) .dvui-ask { opacity: 0; } }
.dvui-root .dvui-flow-canvas .react-flow__node.dvui-flow-tone-accent { border-color: var(--dsw-alias-state-business-primary); border-left-width: 3px; }
.dvui-root .dvui-flow-canvas .react-flow__node.dvui-flow-tone-success { border-color: var(--dsw-alias-state-success-primary); border-left-width: 3px; }
.dvui-root .dvui-flow-canvas .react-flow__node.dvui-flow-tone-warn { border-color: var(--dsw-alias-state-warn-primary); border-left-width: 3px; }
.dvui-root .dvui-flow-canvas .react-flow__node.dvui-flow-tone-bad { border-color: var(--dsw-alias-state-error-primary); border-left-width: 3px; }
.dvui-root .dvui-flow-canvas .react-flow__edge-textbg { rx: 4; ry: 4; }
.dvui-root .dvui-flow-selection { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; min-height: 22px; font-size: 12px; line-height: 18px; padding: 2px 2px 0; }
.dvui-root .dvui-flow-selection > span:first-child { flex: 1 1 auto; min-width: 0; }
.dvui-root .dvui-flow-hint { color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-flow-detail { display: flex; flex-direction: column; gap: 2px; padding: 8px 12px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); }
.dvui-root .dvui-flow-detail-label { font-size: 13px; line-height: 20px; font-weight: 600; }
.dvui-root .dvui-flow-detail-text { color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-flow-detail[data-tone=accent] .dvui-flow-detail-label { color: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-flow-detail[data-tone=success] .dvui-flow-detail-label { color: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-flow-detail[data-tone=warn] .dvui-flow-detail-label { color: var(--dsw-alias-state-warn-primary); }
.dvui-root .dvui-flow-detail[data-tone=bad] .dvui-flow-detail-label { color: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-flow-canvas .react-flow__minimap { width: 96px; height: 64px; }
.dvui-root .dvui-flow-canvas .react-flow__attribution { font-size: 10px; opacity: .55; color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-map { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dvui-root .dvui-map-frame { position: relative; height: 280px; min-height: 180px; overflow: hidden; border: .5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-base); }
.dvui-root .dvui-map-host { position: absolute; inset: 0; }
.dvui-root .dvui-map .maplibregl-map { font-family: inherit; }
.dvui-root .dvui-map .maplibregl-ctrl-group { background: var(--dsw-alias-bg-layer-1); box-shadow: var(--dsw-elevation-stroke); }
.dvui-root .dvui-map .maplibregl-ctrl-group button { color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-map .maplibregl-ctrl-group button + button { border-top-color: var(--dsw-alias-border-l2); }
.dvui-root[data-dvui-scheme=dark] .dvui-map .maplibregl-ctrl-group button .maplibregl-ctrl-icon { filter: invert(1); }
.dvui-root .dvui-map .maplibregl-ctrl-attrib { background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-map-pin { display: block; width: 16px; height: 16px; padding: 0; border: 2px solid var(--dsw-alias-bg-base); border-radius: 50%; background: var(--dvui-accent-fg); box-shadow:0 0 12px var(--dvui-accent-glow),var(--dsw-elevation-panel); cursor: pointer; }
.dvui-root .dvui-map-pin[aria-pressed=true] { background: var(--dvui-good-fg); box-shadow:0 0 14px var(--dvui-good-glow),var(--dsw-elevation-panel); transform: scale(1.18); }
.dvui-root .dvui-map-pin:focus-visible,.dvui-root .dvui-map-location:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dvui-root .dvui-map-notice { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; padding: 16px; text-align: center; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); pointer-events: none; }
.dvui-root .dvui-map-notice small { color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-map-attribution { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-map-attribution a { color: inherit; }
.dvui-root .dvui-map-detail { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; min-width: 0; padding: 8px 12px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); font-size: 13px; line-height: 20px; }
.dvui-root .dvui-map-detail > [role=status] { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.dvui-root .dvui-map-detail > [role=status] > span:first-child { font-weight: 600; }
.dvui-root .dvui-map-detail > [role=status] > span + span { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-map-locations { display: flex; flex-wrap: wrap; gap: 6px; }
.dvui-root .dvui-map-location { padding: 4px 11px; font: inherit; font-size: 12px; line-height: 20px; cursor: pointer; color: var(--dsw-alias-label-primary); border: .5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-base); }
.dvui-root .dvui-map-location[aria-pressed=true] { border-color: var(--dvui-accent-border); background: color-mix(in srgb,var(--dvui-accent-bg) 72%,transparent); font-weight: 600; }
.dvui-root .dvui-map-location:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dvui-root .dvui-map-place { display: inline-flex; align-items: center; gap: 4px; }
@media (hover: hover) { .dvui-root .dvui-map-place:not(:hover):not(:focus-within) .dvui-ask { opacity: 0; } }

/* Flow node/edge treatment adapted from React Flow UI base-node/animated-edge examples and Magic UI Animated Beam (MIT). */
@keyframes dvui-flow-node-in { from { opacity:0; transform:scale(.96) } to { opacity:1; transform:scale(1) } }
@keyframes dvui-flow-beam { from { stroke-dashoffset:188 } to { stroke-dashoffset:0 } }
@keyframes dvui-flow-dash { to { stroke-dashoffset: calc(var(--dvui-dash, 14) * -1px) } }
.dvui-root .dvui-flow-canvas { border-radius:var(--dvui-radius-card); border:.5px solid var(--dsw-alias-border-l2); box-shadow:var(--dvui-shadow-card); }
.dvui-root .dvui-flow-canvas .react-flow__node { border-width:1px; border-radius:var(--dvui-radius-ctl); transition:box-shadow var(--dvui-dur-fast) ease-out,opacity var(--dvui-dur-fast) ease-out,border-color var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-flow-node-body { position:relative; z-index:1; animation:dvui-flow-node-in var(--dvui-dur-slow) var(--dvui-ease-out) backwards; }
.dvui-root .dvui-flow-canvas .react-flow__node.dvui-flow-tone-accent { --_fg:var(--dvui-accent-fg);--_bg:var(--dvui-accent-bg);--_border:var(--dvui-accent-border);--_glow:var(--dvui-accent-glow); }
.dvui-root .dvui-flow-canvas .react-flow__node.dvui-flow-tone-success { --_fg:var(--dvui-good-fg);--_bg:var(--dvui-good-bg);--_border:var(--dvui-good-border);--_glow:var(--dvui-good-glow); }
.dvui-root .dvui-flow-canvas .react-flow__node.dvui-flow-tone-warn { --_fg:var(--dvui-warn-fg);--_bg:var(--dvui-warn-bg);--_border:var(--dvui-warn-border);--_glow:var(--dvui-warn-glow); }
.dvui-root .dvui-flow-canvas .react-flow__node.dvui-flow-tone-bad { --_fg:var(--dvui-bad-fg);--_bg:var(--dvui-bad-bg);--_border:var(--dvui-bad-border);--_glow:var(--dvui-bad-glow); }
.dvui-root .dvui-flow-canvas .react-flow__node.dvui-flow-tone-neutral { --_fg:var(--dvui-neutral-fg);--_bg:var(--dvui-neutral-bg);--_border:var(--dvui-neutral-border);--_glow:var(--dvui-neutral-glow); }
.dvui-root .dvui-flow-canvas .react-flow__node[class*=dvui-flow-tone] { border-color:var(--_border); border-left-width:1px; box-shadow:0 0 0 1px var(--_border); }
.dvui-root .dvui-flow-canvas .react-flow__node[class*=dvui-flow-tone]::after { content:""; position:absolute; inset:0; border-radius:inherit; box-shadow:0 0 14px var(--_glow),0 0 36px color-mix(in srgb,var(--_glow) 45%,transparent); pointer-events:none; animation:dvui-breathe 2.8s ease-in-out infinite; }
.dvui-root .dvui-flow-canvas .react-flow__node[class*=dvui-flow-tone]:hover,.dvui-root .dvui-flow-canvas .react-flow__node.selected,.dvui-root .dvui-flow-canvas .react-flow__node.dvui-flow-related { border-color:var(--_fg) !important; box-shadow:0 0 0 1px var(--_fg); }
.dvui-root .dvui-flow-canvas .react-flow__node[class*=dvui-flow-tone]:hover::after,.dvui-root .dvui-flow-canvas .react-flow__node.selected::after,.dvui-root .dvui-flow-canvas .react-flow__node.dvui-flow-related::after { box-shadow:0 0 28px var(--_glow),0 0 64px color-mix(in srgb,var(--_glow) 45%,transparent); }
.dvui-root .dvui-flow-canvas .react-flow__node.dvui-flow-dim,.dvui-root .dvui-flow-canvas .react-flow__edge.dvui-flow-dim { opacity:.35; }
.dvui-root .dvui-flow-canvas .react-flow__edge { transition:opacity var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-flow-canvas .react-flow__node.dvui-flow-emphasis { background:var(--_bg, var(--dvui-accent-bg, #eff6ff)) !important; }
.dvui-root .dvui-flow-canvas .react-flow__node.dvui-flow-emphasis .dvui-flow-node-label { color:var(--_fg); }
.dvui-root .dvui-flow-edge-label { transition:opacity var(--dvui-dur-fast) ease-out; position:absolute; pointer-events:all; padding:3px 8px; border-radius:999px; border:.5px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); font-size:11px; line-height:15px; box-shadow:var(--dsw-elevation-soft); }
.dvui-root .dvui-flow-edge-label.dvui-flow-dim { opacity:.35; }
.dvui-root .dvui-flow-beam { animation:dvui-flow-beam 2.4s linear infinite; }
.dvui-root .dvui-flow-reverse { animation-direction:reverse; }
.dvui-root .dvui-flow-canvas .react-flow__edge[data-id] .react-flow__edge-path { animation:none; }
.dvui-root .dvui-flow-canvas .react-flow__edge[data-id] .react-flow__edge-path.dvui-flow-dash { animation:dvui-flow-dash .8s linear infinite; }
.dvui-root .dvui-flow-canvas .react-flow__edge[data-id] .react-flow__edge-path.dvui-flow-dash.dvui-flow-reverse { animation-direction:reverse; }
.dvui-root .dvui-flow-legend { display:flex; flex-wrap:wrap; gap:6px 14px; padding:2px 2px 0; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); }
.dvui-root .dvui-flow-legend-item { display:inline-flex; align-items:center; gap:6px; }
.dvui-root .dvui-flow-legend-item i { width:18px; height:2px; border-radius:2px; background:var(--dvui-neutral-fg); box-shadow:0 0 8px var(--dvui-neutral-glow); }
.dvui-root .dvui-flow-legend-item.dvui-flow-edge-accent i { background:var(--dvui-accent-fg); box-shadow:0 0 8px var(--dvui-accent-glow); }
.dvui-root .dvui-flow-legend-item.dvui-flow-edge-success i { background:var(--dvui-good-fg); box-shadow:0 0 8px var(--dvui-good-glow); }
.dvui-root .dvui-flow-legend-item.dvui-flow-edge-warn i { background:var(--dvui-warn-fg); box-shadow:0 0 8px var(--dvui-warn-glow); }
.dvui-root .dvui-flow-legend-item.dvui-flow-edge-bad i { background:var(--dvui-bad-fg); box-shadow:0 0 8px var(--dvui-bad-glow); }
.dvui-root .dvui-map-frame { border-radius:var(--dvui-radius-card); box-shadow:var(--dvui-shadow-card); }
@media (prefers-reduced-motion:reduce) { .dvui-root .dvui-flow-canvas *,.dvui-root .dvui-flow-canvas *::before,.dvui-root .dvui-flow-canvas *::after { animation:none !important; transition:none !important } }

`;
export {
  richStyles
};
