const SANDBOX_SANS_FONT_STACK = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
const SANDBOX_DESIGN_SYSTEM_CSS = `
.dvui-root {
  color: var(--dsw-alias-label-primary);
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  font-size: 14px;
  line-height: 22px;
  min-width: 0;
}
.dvui-root *, .dvui-root *::before, .dvui-root *::after { box-sizing: border-box; }
.dvui-root :focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.dvui-root .dv-stack { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.dvui-root .dv-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.dvui-root .dv-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; min-width: 0; }
.dvui-root .dv-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border: 0;
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: var(--dsw-elevation-stroke);
  min-width: 0;
}
.dvui-root .dv-card-flat { border: 0.5px solid var(--dsw-alias-border-l3); box-shadow: none; }
.dvui-root .dv-title { font-size: 16px; line-height: 24px; font-weight: 500; }
.dvui-root .dv-heading { font-size: 14px; line-height: 22px; font-weight: 500; }
.dvui-root .dv-meta { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dv-muted { color: var(--dsw-alias-label-tertiary); }
.dvui-root .dv-num { font-variant-numeric: tabular-nums; }
.dvui-root .dv-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 8px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-2);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}
.dvui-root .dv-badge-info { border-color: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-state-business-primary); }
.dvui-root .dv-badge-success { border-color: var(--dsw-alias-state-success-primary); color: var(--dsw-alias-state-success-primary); }
.dvui-root .dv-badge-warn { border-color: var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-state-warn-primary); }
.dvui-root .dv-badge-error { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
.dvui-root .dv-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  cursor: pointer;
  transition: background-color 160ms var(--ds-ease-in-out), border-color 160ms var(--ds-ease-in-out);
}
.dvui-root .dv-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dvui-root .dv-btn-primary { border-color: transparent; background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
.dvui-root .dv-btn-primary:hover { background: var(--dsw-alias-button-primary-hover); }
.dvui-root .dv-btn-ghost { border-color: transparent; background: none; }
.dvui-root .dv-btn:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; }
.dvui-root .dv-tabs { display: flex; gap: 4px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.dvui-root .dv-tab {
  padding: 6px 10px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: none;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  cursor: pointer;
}
.dvui-root .dv-tab[aria-selected='true'] { border-bottom-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary); }
.dvui-root .dv-table { width: 100%; border-collapse: collapse; font-size: 13px; line-height: 20px; }
.dvui-root .dv-table th, .dvui-root .dv-table td { padding: 6px 8px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); text-align: start; }
.dvui-root .dv-table th { color: var(--dsw-alias-label-secondary); font-weight: 500; }
.dvui-root .dv-metric { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dvui-root .dv-metric-value { font-size: 20px; line-height: 28px; font-weight: 500; font-variant-numeric: tabular-nums; }
.dvui-root .dv-callout {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 14px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-left: 3px solid var(--dsw-alias-state-business-primary);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}
.dvui-root .dv-callout-success { border-left-color: var(--dsw-alias-state-success-primary); }
.dvui-root .dv-callout-warn { border-left-color: var(--dsw-alias-state-warn-primary); }
.dvui-root .dv-callout-error { border-left-color: var(--dsw-alias-state-error-primary); }
.dvui-root .dv-progress { height: 6px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-3); overflow: hidden; }
.dvui-root .dv-progress-bar { height: 100%; background: var(--dsw-alias-brand-primary); }
@media (prefers-reduced-motion: reduce) {
  .dvui-root .dv-btn { transition-duration: 0.01ms; }
}
`;
const SANDBOX_DESIGN_SYSTEM_STYLE_ID = "dvui-design-system";
export {
  SANDBOX_DESIGN_SYSTEM_CSS,
  SANDBOX_DESIGN_SYSTEM_STYLE_ID,
  SANDBOX_SANS_FONT_STACK
};
