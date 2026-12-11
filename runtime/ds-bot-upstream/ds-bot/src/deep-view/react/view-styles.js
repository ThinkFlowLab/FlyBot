const viewStyles = `
.dvui-root { min-width: 0; color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 14px; line-height: 22px; }
.dvui-root * { box-sizing: border-box; }
.dvui-root .dvui-view { min-width: 0; display: flex; flex-direction: column; gap: 14px; margin: 14px 0; padding: 14px 16px; border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1); border: 0; box-shadow: var(--dsw-elevation-stroke); }
.dvui-root .dvui-bare { gap: 12px; }
.dvui-root .dvui-bare-inline { padding: 0; background: transparent; box-shadow: none; border-radius: 0; }
.dvui-root .dvui-framed { width: 100%; }
.dvui-root .dvui-settled .dvui-option-label,.dvui-root .dvui-settled .dvui-option-desc { color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-head { display: flex; align-items: center; gap: 8px; min-width: 0; padding-bottom: 10px; border-bottom: .5px solid var(--dsw-alias-border-l2); }
.dvui-root .dvui-head-tools-only { padding-bottom: 0; border-bottom: 0; margin-bottom: -6px; justify-content: flex-end; }
.dvui-root .dvui-title { flex: 1 1 0; min-width: 0; margin: 0; font-size: 14px; line-height: 22px; font-weight: 600; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dvui-root .dvui-body { min-width: 0; }
.dvui-root .dvui-stack { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.dvui-root .dvui-row { display: flex; flex-wrap: wrap; gap: 12px; min-width: 0; align-items: stretch; }
.dvui-root .dvui-row > * { flex: 1 1 160px; min-width: 0; }
.dvui-root .dvui-metric { display: flex; flex-direction: column; gap: 4px; min-width: 0; padding: 10px 12px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); }
.dvui-root .dvui-metric-label,.dvui-root .dvui-caption,.dvui-root .dvui-field-label,.dvui-root .dvui-input-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
.dvui-root .dvui-input-label,.dvui-root .dvui-field-label { color: var(--dsw-alias-label-secondary); font-weight: 500; }
.dvui-root .dvui-metric-delta { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; line-height: 18px; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-metric-delta[data-tone=good] { color: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-metric-delta[data-tone=bad] { color: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-metric-trend { display: block; height: 44px; }
.dvui-root .dvui-metric-trend svg { display: block; width: 100%; height: 44px; }
.dvui-root .dvui-metric-target { display: flex; flex-direction: column; gap: 4px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-metric-target-bar { display: block; height: 4px; border-radius: 2px; background: var(--dsw-alias-border-l2); overflow: hidden; }
.dvui-root .dvui-metric-target-bar i { display: block; height: 100%; background: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-metric-value { font-size: 22px; line-height: 28px; font-weight: 600; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-metric[data-tone=accent] .dvui-metric-value { color: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-metric[data-tone=good] .dvui-metric-value { color: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-metric[data-tone=warn] .dvui-metric-value { color: var(--dsw-alias-state-warn-primary); }
.dvui-root .dvui-metric[data-tone=bad] .dvui-metric-value { color: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-muted { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-muted * { font-size: inherit !important; line-height: inherit !important; color: inherit !important; }
.dvui-root .dvui-table-wrap { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.dvui-root .dvui-table { max-width: 100%; overflow-x: auto; border: .5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-base); }
.dvui-root .dvui-table table { border-collapse: collapse; min-width: 100%; font-size: 13px; line-height: 20px; }
.dvui-root .dvui-table thead { background: var(--dsw-alias-bg-layer-2); }
.dvui-root .dvui-table th { padding: 8px 12px; font-size: 12px; line-height: 18px; font-weight: 600; text-align: start; white-space: nowrap; color: var(--dsw-alias-label-secondary); border-bottom: .5px solid var(--dsw-alias-border-l2); }
.dvui-root .dvui-table th.dvui-num { text-align: end; }
.dvui-root .dvui-table td { padding: 8px 12px; max-width: 320px; vertical-align: top; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-table td p { margin: 0; }
.dvui-root .dvui-table tbody tr + tr > * { border-top: .5px solid var(--dsw-alias-border-l1); }
.dvui-root .dvui-table tbody tr:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dvui-root .dvui-table-sort { display: inline-flex; align-items: center; gap: 4px; padding: 0; border: 0; background: none; font: inherit; color: inherit; cursor: pointer; }
.dvui-root .dvui-table-sort:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dvui-root .dvui-table tr[data-highlight] { background: var(--dsw-alias-bg-layer-2); }
.dvui-root .dvui-table-frozen .dvui-table th.dvui-table-sticky, .dvui-root .dvui-table-frozen .dvui-table td.dvui-table-sticky { position: sticky; left: 0; z-index: 2; background: var(--dsw-alias-bg-base); }
.dvui-root .dvui-table-frozen .dvui-table th.dvui-table-sticky { background: var(--dsw-alias-bg-layer-2); }
.dvui-root .dvui-table-frozen .dvui-table tbody tr:hover td.dvui-table-sticky { background: var(--dsw-alias-interactive-bg-hover); }
.dvui-root .dvui-table-frozen .dvui-table tr[data-highlight] td.dvui-table-sticky { background: var(--dsw-alias-bg-layer-2); }
.dvui-root .dvui-table-bar { display: block; width: 72px; height: 6px; border-radius: 3px; background: var(--dsw-alias-border-l2); overflow: hidden; }
.dvui-root .dvui-table-bar i { display: block; height: 100%; background: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-table-spark { display: block; width: 72px; height: 24px; }
.dvui-root .dvui-table tbody th { font-size: 13px; line-height: 20px; font-weight: 500; border-bottom: 0; color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-num { text-align: end; font-variant-numeric: tabular-nums; white-space: nowrap; }
.dvui-root .dvui-ask { flex: none; display: inline-flex; align-items: center; min-height: 22px; padding: 0 8px; border: .5px solid var(--dsw-alias-border-l3); border-radius: 999px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; line-height: 20px; white-space: nowrap; cursor: pointer; }
.dvui-root .dvui-ask:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-ask-cell { width: 1%; padding: 4px 8px; text-align: end; vertical-align: middle; }
@media (hover: hover) { .dvui-root .dvui-table tbody tr:not(:hover):not(:focus-within) .dvui-ask { opacity: 0; } }
.dvui-root .dvui-progress { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.dvui-root .dvui-progress-label { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.dvui-root .dvui-progress-label > span:first-child { color: var(--dsw-alias-label-primary); font-weight: 500; }
.dvui-root .dvui-progress-track { height: 8px; border-radius: 999px; background: var(--dsw-alias-bg-layer-3); overflow: hidden; }
.dvui-root .dvui-progress-fill { height: 100%; border-radius: inherit; background: var(--dsw-alias-state-business-primary); transition: width .15s ease; }
.dvui-root .dvui-progress[data-tone=good] .dvui-progress-fill { background: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-progress[data-tone=warn] .dvui-progress-fill { background: var(--dsw-alias-state-warn-primary); }
.dvui-root .dvui-progress[data-tone=bad] .dvui-progress-fill { background: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-step-dot { background: transparent; }
.dvui-root .dvui-step[data-status=done] .dvui-step-dot { background: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-step[data-status=active] .dvui-step-dot { background: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-step[data-status=blocked] .dvui-step-dot { background: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-step-line { width: 1.5px; background: var(--dsw-alias-border-l2); }
.dvui-root .dvui-step-time { margin-left: 8px; font-size: 11px; line-height: 16px; font-weight: 400; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.dvui-root .dvui-step-detail > summary { cursor: pointer; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-step-detail > summary:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dvui-root .dvui-callout { display: flex; gap: 10px; padding: 10px 12px; border: .5px solid var(--dsw-alias-border-l2); border-left: 3px solid var(--dsw-alias-state-business-primary); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-callout[data-tone=good] { border-left-color: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-callout[data-tone=warn] { border-left-color: var(--dsw-alias-state-warn-primary); }
.dvui-root .dvui-callout[data-tone=bad] { border-left-color: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-callout-icon { flex: none; display: flex; padding-top: 3px; color: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-callout[data-tone=good] .dvui-callout-icon { color: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-callout[data-tone=warn] .dvui-callout-icon { color: var(--dsw-alias-state-warn-primary); }
.dvui-root .dvui-callout[data-tone=bad] .dvui-callout-icon { color: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-callout > div { flex: 1 1 auto; min-width: 0; }
.dvui-root .dvui-sources { display: flex; flex-wrap: wrap; gap: 6px; }
.dvui-root .dvui-source { display: inline-flex; align-items: center; gap: 5px; max-width: 100%; min-height: 26px; padding: 2px 8px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; text-decoration: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dvui-root .dvui-source:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-sources-numbered { flex-direction: column; align-items: flex-start; gap: 4px; }
.dvui-root .dvui-sources-numbered .dvui-source { position: relative; overflow: visible; min-width: 0; max-width: 100%; }
.dvui-root .dvui-sources-numbered .dvui-source-number { flex: none; }
.dvui-root .dvui-sources-numbered .dvui-source-label, .dvui-root .dvui-sources-numbered .dvui-source-domain { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.dvui-root .dvui-source-number { display: inline-flex; align-items: center; justify-content: center; min-width: 18px; height: 18px; padding: 0 4px; border-radius: 999px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; font-variant-numeric: tabular-nums; }
.dvui-root .dvui-source-domain { color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-source-preview { position: absolute; left: 0; top: calc(100% + 6px); z-index: 3; display: none; flex-direction: column; gap: 2px; max-width: 320px; padding: 8px 10px; border: .5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-base); box-shadow: var(--dsw-elevation-panel); color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; white-space: normal; overflow-wrap: anywhere; }
.dvui-root .dvui-source:hover .dvui-source-preview, .dvui-root .dvui-source:focus-visible .dvui-source-preview { display: flex; }
.dvui-root .dvui-input-row { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.dvui-root .dvui-input-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
.dvui-root .dvui-input-value { font-size: 14px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }
.dvui-root .dvui-range { appearance: none; width: 100%; height: 22px; margin: 0; background: transparent; cursor: pointer; }
.dvui-root .dvui-range:disabled { cursor: default; opacity: .55; }
.dvui-root .dvui-range::-webkit-slider-runnable-track { height: 6px; border-radius: 999px; background: linear-gradient(to right, var(--dsw-alias-state-business-primary) var(--_dvui-fill, 0%), var(--dsw-alias-bg-layer-3) var(--_dvui-fill, 0%)); }
.dvui-root .dvui-range::-moz-range-track { height: 6px; border-radius: 999px; background: var(--dsw-alias-bg-layer-3); }
.dvui-root .dvui-range::-moz-range-progress { height: 6px; border-radius: 999px; background: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-range::-webkit-slider-thumb { appearance: none; width: 16px; height: 16px; margin-top: -5px; border-radius: 50%; background: var(--dsw-alias-bg-base); border: 2px solid var(--dsw-alias-state-business-primary); box-shadow: var(--dsw-elevation-soft); }
.dvui-root .dvui-range::-moz-range-thumb { width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-bg-base); border: 2px solid var(--dsw-alias-state-business-primary); box-shadow: var(--dsw-elevation-soft); }
.dvui-root .dvui-number { display: flex; align-items: center; gap: 8px; max-width: 220px; }
.dvui-root .dvui-unit { flex: none; font-size: 13px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-seg { display: inline-flex; flex-wrap: wrap; gap: 2px; padding: 3px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); }
.dvui-root .dvui-choice-seg { align-self: flex-start; max-width: 100%; }
.dvui-root .dvui-seg button { flex: 0 1 auto; min-height: 28px; padding: 4px 12px; border: 0; border-radius: var(--dsw-radius-sm); background: none; font: inherit; font-size: 13px; line-height: 18px; color: var(--dsw-alias-label-secondary); cursor: pointer; overflow-wrap: anywhere; }
.dvui-root .dvui-seg button:hover:not(:disabled):not([aria-pressed=true]) { color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-seg button[aria-pressed=true] { background: transparent; color: var(--dsw-alias-label-primary); font-weight: 500; }
.dvui-root .dvui-radios,.dvui-root .dvui-checks { display: flex; flex-direction: column; gap: 2px; }
.dvui-root .dvui-radio,.dvui-root .dvui-check-option { display: flex; align-items: center; gap: 8px; min-height: 32px; padding: 5px 8px; margin: 0 -8px; border: 0; border-radius: var(--dsw-radius-sm); background: none; font: inherit; text-align: start; color: inherit; cursor: pointer; }
.dvui-root .dvui-radio:hover:not(:disabled),.dvui-root .dvui-check-option:hover:not(:disabled),.dvui-root .dvui-option:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dvui-root .dvui-radio-dot { flex: none; width: 16px; height: 16px; border-radius: 50%; box-shadow: inset 0 0 0 1.5px var(--dsw-alias-border-l4); background: var(--dsw-alias-bg-base); }
.dvui-root .dvui-radio[aria-checked=true] .dvui-radio-dot { box-shadow: inset 0 0 0 5px var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-check-box { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; border-radius: var(--dsw-radius-sm); box-shadow: inset 0 0 0 1.5px var(--dsw-alias-border-l4); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary-foreground); }
.dvui-root .dvui-check-option[aria-checked=true] .dvui-check-box { box-shadow: none; background: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-custom-row { display: flex; align-items: center; gap: 8px; min-width: 0; margin-top: 2px; }
.dvui-root .dvui-custom-row > .dvui-radio,.dvui-root .dvui-custom-row > .dvui-check-option { flex: none; margin: 0; padding: 4px; }
.dvui-root .dvui-custom-input { flex: 1 1 auto; min-height: 30px; padding: 4px 10px; }
.dvui-root .dvui-toggle { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 30px; padding: 2px 0; }
.dvui-root .dvui-switch { position: relative; flex: none; width: 36px; height: 20px; padding: 0; border: .5px solid var(--dsw-alias-border-l3); border-radius: 999px; background: var(--dsw-alias-bg-layer-3); cursor: pointer; }
.dvui-root .dvui-switch[aria-checked=true] { border-color: transparent; background: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-switch-knob { position: absolute; top: 1.5px; left: 1.5px; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-bg-base); box-shadow: var(--dsw-elevation-soft); transition: transform .15s ease; }
.dvui-root .dvui-switch[aria-checked=true] .dvui-switch-knob { transform: translateX(16px); }
.dvui-root .dvui-options { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dvui-root .dvui-option { position: relative; display: flex; align-items: flex-start; gap: 10px; width: 100%; min-width: 0; margin: 0; border: .5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-base); padding: 9px 12px; font: inherit; color: inherit; text-align: start; cursor: pointer; }
.dvui-root .dvui-option-custom { align-items: center; cursor: default; }
.dvui-root .dvui-option[aria-pressed=true],.dvui-root .dvui-option[data-selected] { border-color: var(--dsw-alias-state-business-primary); background: var(--dsw-alias-interactive-bg-active); }
.dvui-root .dvui-key { flex: none; width: 22px; height: 22px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 500; line-height: 22px; text-align: center; }
.dvui-root .dvui-option[aria-pressed=true] .dvui-key,.dvui-root .dvui-option[data-selected] .dvui-key { background: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-label-primary-foreground); }
.dvui-root .dvui-option-body { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; padding-top: 1px; }
.dvui-root .dvui-option-label { font-size: 13px; line-height: 20px; font-weight: 500; overflow-wrap: anywhere; }
.dvui-root .dvui-option-desc { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dvui-root .dvui-check { flex: none; display: inline-flex; align-items: center; padding-top: 2px; color: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-input { width: 100%; min-width: 0; min-height: 34px; padding: 6px 12px; border: .5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); outline: none; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 20px; }
.dvui-root .dvui-input::placeholder { color: var(--dsw-alias-label-dimmed); }
.dvui-root .dvui-input:focus-visible { border-color: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 8px; padding-top: 2px; }
.dvui-root .dvui-submit,.dvui-root .dvui-button { flex: none; }
.dvui-root button:disabled { opacity: .45; cursor: default; }
.dvui-root .dvui-badge { display: inline-flex; align-items: center; height: 24px; padding: 0 9px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); border: .5px solid var(--dsw-alias-border-l3); color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 22px; }
.dvui-root .dvui-settled-bar { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; min-height: 34px; margin: 0; padding: 6px 10px; border: .5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; line-height: 20px; text-align: start; cursor: pointer; }
.dvui-root .dvui-settled-bar:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-settled-check { flex: none; display: inline-flex; align-items: center; color: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-settled-text { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary); font-weight: 500; }
.dvui-root .dvui-settled-toggle { flex: none; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-view.dvui-collapsed { gap: 0; padding: 0; background: transparent; box-shadow: none; }
.dvui-root .dvui-view.dvui-collapsed > .dvui-head,.dvui-root .dvui-view.dvui-collapsed > .dvui-body,.dvui-root .dvui-view.dvui-collapsed > .dvui-local-note { display: none; }
.dvui-root .dvui-fence-collapsed { margin: 10px 0; }
.dvui-root .dvui-fence-collapsed > .dvui-view,.dvui-root .dvui-fence-collapsed > .dvui-status { display: none; }
.dvui-root .dvui-dock-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; padding-top: 8px; border-top: .5px solid var(--dsw-alias-border-l2); font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-tools { position: relative; flex: none; align-self: center; }
.dvui-root .dvui-more,.dvui-root .dvui-dismiss { width: 28px; height: 28px; padding: 0; border: 0; border-radius: var(--dsw-radius-sm); background: none; color: var(--dsw-alias-label-secondary); display: flex; align-items: center; justify-content: center; cursor: pointer; }
.dvui-root .dvui-more:hover,.dvui-root .dvui-dismiss:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-menu { position: absolute; top: 32px; right: 0; z-index: 6; min-width: 180px; padding: 6px; border-radius: var(--dsw-radius-md); background: var(--dsw-menu-surface-fill); backdrop-filter: var(--dsw-menu-backdrop-filter); box-shadow: var(--dsw-elevation-prominent); display: flex; flex-direction: column; gap: 2px; }
.dvui-root .dvui-menu button { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 30px; text-align: left; border: 0; background: none; border-radius: var(--dsw-radius-sm); padding: 6px 8px; font: inherit; font-size: 13px; line-height: 18px; color: var(--dsw-alias-label-primary); cursor: pointer; }
.dvui-root .dvui-menu button:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dvui-root .dvui-menu-label { padding: 2px 8px; font-size: 11px; line-height: 14px; color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-local-note { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-chart { position: relative; margin: 0; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
.dvui-root .dvui-chart-plot { position: relative; min-width: 0; }
.dvui-root .dvui-chart-svg { display: block; overflow: visible; outline: none; font-family: inherit; }
.dvui-root .dvui-chart-svg text { pointer-events: none; }
.dvui-root .dvui-chart-grid { stroke: var(--dsw-alias-border-l2); stroke-width: 1; stroke-dasharray: 3 3; }
.dvui-root .dvui-chart-tick { font-size: 12px; fill: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.dvui-root .dvui-chart-label,.dvui-root .dvui-chart-value { font-size: 12px; fill: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-chart-value { font-variant-numeric: tabular-nums; }
.dvui-root .dvui-chart-center { font-size: 16px; font-weight: 600; fill: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }
.dvui-root .dvui-chart-center-name { font-size: 12px; fill: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-chart-mark[data-dim],.dvui-root .dvui-chart-scatter-point[data-dim] { opacity: .28; }
.dvui-root .dvui-chart-scatter-point { cursor: pointer; transition: opacity var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-chart-scatter-selected { stroke: var(--dsw-alias-label-primary); stroke-width: 1.75; }
.dvui-root .dvui-chart-status { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-chart-line { fill: none; stroke-width: 2.25; stroke-linecap: round; stroke-linejoin: round; }
.dvui-root .dvui-chart-area { opacity: .16; }
.dvui-root .dvui-chart-guide { stroke: var(--dsw-alias-border-l3); stroke-width: 1; }
.dvui-root .dvui-chart-target { stroke: var(--dsw-alias-label-tertiary); stroke-width: 1.5; stroke-dasharray: 5 4; }
.dvui-root .dvui-chart-annotation { font-size: 11px; fill: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-chart-annotation-dot { fill: var(--dsw-alias-label-primary); }
.dvui-root .dvui-chart-hit { fill: transparent; }
.dvui-root .dvui-chart-tip { border:1px solid var(--dsw-alias-border-l1); box-shadow:var(--dvui-shadow-card); position: absolute; z-index: 6; pointer-events: none; transform: translate(var(--_dvui-tip-x, -50%), var(--_dvui-tip-y, calc(-100% - 8px))); display: flex; flex-direction: column; gap: 3px; padding: 6px 10px; border-radius: var(--dsw-radius-md); background: var(--dsw-menu-surface-fill); backdrop-filter: var(--dsw-menu-backdrop-filter); font-size: 12px; line-height: 16px; white-space: nowrap; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-chart-tip span { display: flex; align-items: center; gap: 6px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-chart-tip-box { position: absolute; z-index: 6; transform: translate(var(--_dvui-tip-x, -50%), var(--_dvui-tip-y, calc(-100% - 8px))); display: flex; flex-direction: column; align-items: flex-start; gap: 4px; pointer-events: none; }
.dvui-root .dvui-chart-tip-box .dvui-chart-tip { position: static; transform: none; }
.dvui-root .dvui-chart-ask { pointer-events: auto; }
.dvui-root .dvui-chart-tip i,.dvui-root .dvui-chart-key i { flex: none; width: 8px; height: 8px; border-radius: 50%; }
.dvui-root .dvui-chart-legend { display: flex; flex-wrap: wrap; gap: 6px 14px; padding-right: 32px; }
.dvui-root .dvui-chart-key { display: inline-flex; align-items: center; gap: 6px; min-height: 22px; padding: 0; border: 0; background: none; font: inherit; font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.dvui-root .dvui-chart-key[aria-pressed=false],.dvui-root .dvui-chart-key[data-dim] { opacity: .4; }
.dvui-root .dvui-chart-legend-list { flex-direction: column; flex-wrap: nowrap; gap: 6px; padding: 0; min-width: 0; }
.dvui-root .dvui-chart-legend-list .dvui-chart-key { cursor: default; width: 100%; }
.dvui-root .dvui-chart-key-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-chart-key-value { flex: none; font-variant-numeric: tabular-nums; }
.dvui-root .dvui-chart-donut { display: flex; flex-direction: column; align-items: center; gap: 14px; }
.dvui-root .dvui-chart-donut-beside { flex-direction: row; align-items: center; justify-content: center; gap: 28px; }
.dvui-root .dvui-chart-donut-beside .dvui-chart-legend-list { flex: 1 1 auto; max-width: 280px; }
.dvui-root .dvui-chart-copied { position: absolute; top: 2px; right: 36px; font-size: 12px; line-height: 16px; color: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-unknown { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dvui-root .dvui-tool-loading, .dvui-root.dvui-tool-loading { padding: 6px 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.dvui-root.dvui-dock { width: 100%; padding: 12px 14px; box-sizing: border-box; border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1); box-shadow: var(--dsw-elevation-stroke); }
.dvui-root.dvui-dock .dvui-view, .dvui-root .dvui-view.dvui-embedded { margin: 0; padding: 0; border: 0; background: transparent; box-shadow: none; border-radius: 0; }
.dvui-root.dvui-activity .dvui-steps .dvui-step[data-status=pending] { display: none; }
.dvui-root.dvui-activity .dvui-steps .dvui-step[data-status=done] { display: none; }
.dvui-root.dvui-activity .dvui-title { font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.dvui-root.dvui-activity .dvui-view { gap: 4px; }
.dvui-root .dvui-status { margin: 6px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-draft-choice { margin-top: 10px; padding-top: 10px; border-top: .5px solid var(--dsw-alias-border-l2); }
.dvui-root .dvui-draft-choice > p { margin: 0 0 8px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.dvui-root.dvui-selection { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 2px; max-width: 100%; padding: 3px; border: .5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md); background: var(--dsw-menu-surface-fill); backdrop-filter: var(--dsw-menu-backdrop-filter); box-shadow: var(--dsw-elevation-prominent); }
.dvui-root .dvui-selection-action { min-height: 26px; padding: 0 9px; border: 0; border-radius: var(--dsw-radius-sm); background: none; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 20px; white-space: nowrap; cursor: pointer; }
.dvui-root .dvui-selection-action:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dvui-root .dvui-selection .dvui-draft-choice { margin: 0; padding: 2px 4px 4px; border-top: 0; }
.dvui-root .dvui-selection .dvui-actions { padding-top: 0; }
.dvui-root .dvui-selection .dvui-tool-error { margin: 2px 6px; }
.dvui-root .dvui-fence { min-width: 0; }
.dvui-root .dvui-fence-pending { display: flex; align-items: center; gap: 10px; min-height: 36px; margin: 12px 0; padding: 8px 14px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); border: .5px dashed var(--dsw-alias-border-l3); color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.dvui-root .dvui-fence-title { margin: 0; color: var(--dsw-alias-label-primary); font-size: 13px; font-weight: 500; line-height: 20px; }
.dvui-root .dvui-fence-hint { flex: none; }
.dvui-root .dvui-fence-failed { margin: 12px 0; padding: 10px 14px; border-radius: var(--dsw-radius-md); border: .5px solid var(--dsw-alias-border-l3); border-left: 3px solid var(--dsw-alias-state-warn-primary); background: var(--dsw-alias-bg-layer-1); }
.dvui-root .dvui-fence-source { margin: 6px 0 0; }
.dvui-root .dvui-fence-source > summary { cursor: pointer; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.dvui-root .dvui-fence-code { margin-top: 8px; }
.dvui-root .dvui-legacy-badges { display: flex; flex-wrap: wrap; gap: 6px; }
.dvui-root .dvui-legacy-summary { margin: 0; padding-left: 18px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-tool-error, .dvui-root.dvui-tool-error { margin: 4px 0; color: var(--dsw-alias-label-error); font-size: 12px; line-height: 18px; }
.dvui-root .dvui-canvas-card { display: flex; flex-direction: column; gap: 8px; margin: 8px 0; padding: 10px 12px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); }
.dvui-root .dvui-canvas-card-head { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 4px 10px; min-width: 0; }
.dvui-canvas-inline-shell, .dvui-root .dvui-canvas-inline-shell { box-sizing: border-box; width: 560px; max-width: 100%; min-width: 0; overflow: hidden; border: .5px solid var(--dsw-alias-border-l2, var(--bt-line)); border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-base, var(--bt-card)); }
.dvui-root .dvui-canvas-card-title { color: var(--dsw-alias-label-primary); font-size: 13px; font-weight: 500; line-height: 20px; overflow-wrap: anywhere; }
.dvui-root .dvui-canvas-card-path { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.dvui-root .dvui-canvas-card-notice { margin: 2px 0 0; padding: 6px 10px; border-radius: var(--dsw-radius-sm); border-left: 2px solid var(--dsw-alias-state-warn-primary); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.dvui-root.dvui-canvas { display: flex; flex-direction: column; width: 100%; height: 100%; min-height: 240px; }
.dvui-root.dvui-canvas.dvui-canvas-inline { height: auto; min-height: 80px; }
.dvui-root .dvui-canvas-frame { flex: 1 1 auto; display: block; width: 100%; min-height: 240px; border: none; background: var(--dsw-alias-bg-base); }
.dvui-root .dvui-canvas-frame-inline { flex: none; min-height: 80px; max-height: 1600px; overflow: hidden; }
.dvui-root .dvui-canvas-status { flex: 1 1 auto; margin: 0; padding: 10px; color: var(--dsw-alias-label-secondary); white-space: normal; }
.dvui-root .dvui-canvas-errors { flex: none; max-height: 45%; overflow-y: auto; padding: 8px 10px; border-top: .5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); }
.dvui-root .dvui-canvas-errors-list { margin: 0; padding: 0 0 0 18px; color: var(--dsw-alias-label-error); font-size: 12px; line-height: 18px; }
.dvui-root .dvui-canvas-errors-list li { overflow-wrap: anywhere; white-space: pre-wrap; }
.dvui-root .dvui-canvas-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.dvui-root button:focus-visible,.dvui-root a:focus-visible,.dvui-root input:focus-visible,.dvui-root textarea:focus-visible,.dvui-root summary:focus-visible,.dvui-root .dvui-chart-svg:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
@media (hover: hover) { .dvui-root .dvui-tools:not(:focus-within):not([data-open]) { opacity: 0; } .dvui-root .dvui-view:hover .dvui-tools { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .dvui-root * { transition: none !important; } }
@keyframes dvui-card-in { from { opacity:0; transform:translateY(6px); filter:blur(4px) } to { opacity:1; transform:translateY(0); filter:blur(0) } }
@keyframes dvui-pop { 0% { opacity:0; transform:scale(.92) } 100% { opacity:1; transform:scale(1) } }
@keyframes dvui-pulse-ring { 0% { box-shadow:0 0 0 0 var(--dvui-accent-glow) } 70% { box-shadow:0 0 0 7px transparent } 100% { box-shadow:0 0 0 0 transparent } }
@keyframes dvui-breathe { 0%,100% { opacity:.7 } 50% { opacity:1 } }
@keyframes dvui-shimmer { from { transform:translateX(-110%) } to { transform:translateX(240%) } }
@keyframes dvui-chart-draw { to { stroke-dashoffset:0 } }
.dvui-root .dvui-view { position:relative; padding:16px 18px; border-radius:var(--dvui-radius-card); border:.5px solid var(--dsw-alias-border-l2); box-shadow:var(--dvui-shadow-card); animation:dvui-card-in var(--dvui-dur-slow) var(--dvui-ease-out) backwards; }
.dvui-root .dvui-view::before { content:""; position:absolute; inset:0 0 auto; height:1px; border-radius:inherit; background:linear-gradient(90deg,transparent,light-dark(transparent,rgba(255,255,255,.2)),transparent); pointer-events:none; z-index:0; }
.dvui-root .dvui-view::after { content:""; position:absolute; top:0; left:8%; width:72%; height:72px; border-radius:0 0 50% 50%; background:radial-gradient(closest-side,light-dark(transparent,var(--dvui-accent-glow)),transparent); opacity:.12; pointer-events:none; z-index:0; }
.dvui-root .dvui-view > * { position:relative; z-index:1; }
.dvui-root .dvui-view > .dvui-head { z-index:2; }
.dvui-root .dvui-view.dvui-bare-inline { padding:0; border:0; border-radius:0; box-shadow:none; }
.dvui-root .dvui-view.dvui-bare-inline::before,.dvui-root .dvui-view.dvui-bare-inline::after { content:none; }
.dvui-root .dvui-body > .dvui-stack > *,.dvui-root .dvui-body > * { animation:dvui-card-in var(--dvui-dur) var(--dvui-ease-out) backwards; }
.dvui-root .dvui-body > .dvui-stack > *:nth-child(2),.dvui-root .dvui-body > *:nth-child(2) { animation-delay:40ms }
.dvui-root .dvui-body > .dvui-stack > *:nth-child(3),.dvui-root .dvui-body > *:nth-child(3) { animation-delay:80ms }
.dvui-root .dvui-body > .dvui-stack > *:nth-child(4),.dvui-root .dvui-body > *:nth-child(4) { animation-delay:120ms }
.dvui-root .dvui-body > .dvui-stack > *:nth-child(5),.dvui-root .dvui-body > *:nth-child(5) { animation-delay:160ms }
.dvui-root .dvui-body > .dvui-stack > *:nth-child(6),.dvui-root .dvui-body > *:nth-child(6) { animation-delay:200ms }
.dvui-root .dvui-body > .dvui-stack > *:nth-child(7),.dvui-root .dvui-body > *:nth-child(7) { animation-delay:240ms }
.dvui-root .dvui-body > .dvui-stack > *:nth-child(n+8),.dvui-root .dvui-body > *:nth-child(n+8) { animation-delay:280ms }
.dvui-root .dvui-head { padding-bottom:12px; margin-bottom:1px; }
.dvui-root .dvui-title { font-size:14.5px; letter-spacing:-.01em; }
.dvui-root .dvui-metric { position:relative; gap:5px; padding:13px 14px 12px; border-radius:var(--dvui-radius-ctl); border:.5px solid var(--dsw-alias-border-l1); transition:border-color var(--dvui-dur-fast) ease-out,box-shadow var(--dvui-dur-fast) ease-out,transform var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-metric::before { content:""; position:absolute; inset:0 0 auto; height:3px; border-radius:var(--dvui-radius-ctl) var(--dvui-radius-ctl) 0 0; background:var(--_tone,var(--dvui-neutral-fg)); z-index:1; }
.dvui-root .dvui-metric[data-tone] { border-color:var(--_border); box-shadow:0 0 0 1px var(--_border); }
.dvui-root .dvui-metric[data-tone]::after { content:""; position:absolute; inset:0; border-radius:inherit; box-shadow:0 0 14px var(--_glow),0 0 36px color-mix(in srgb,var(--_glow) 45%,transparent); pointer-events:none; animation:dvui-breathe 2.8s ease-in-out infinite; }
.dvui-root .dvui-metric > * { position:relative; z-index:1; }
.dvui-root .dvui-metric[data-tone=accent] { --_tone:var(--dvui-accent-fg);--_border:var(--dvui-accent-border);--_glow:var(--dvui-accent-glow) }
.dvui-root .dvui-metric[data-tone=good] { --_tone:var(--dvui-good-fg);--_border:var(--dvui-good-border);--_glow:var(--dvui-good-glow) }
.dvui-root .dvui-metric[data-tone=warn] { --_tone:var(--dvui-warn-fg);--_border:var(--dvui-warn-border);--_glow:var(--dvui-warn-glow) }
.dvui-root .dvui-metric[data-tone=bad] { --_tone:var(--dvui-bad-fg);--_border:var(--dvui-bad-border);--_glow:var(--dvui-bad-glow) }
.dvui-root .dvui-metric-label { letter-spacing:.01em; font-weight:500; }
.dvui-root .dvui-metric-value { font-size:28px; line-height:32px; letter-spacing:-.025em; }
.dvui-root .dvui-metric[data-tone] .dvui-metric-value { color:var(--_tone) !important; }
.dvui-root .dvui-progress { --_tone:var(--dvui-accent-fg,#2563eb) }
.dvui-root .dvui-progress[data-tone=good] { --_tone:var(--dvui-good-fg,#059669) }.dvui-root .dvui-progress[data-tone=warn] { --_tone:var(--dvui-warn-fg,#d97706) }.dvui-root .dvui-progress[data-tone=bad] { --_tone:var(--dvui-bad-fg,#e11d48) }
@supports (color: light-dark(black, white)) {
.dvui-root .dvui-progress-track { height:9px; background:color-mix(in srgb,var(--_tone) 12%,var(--dsw-alias-bg-layer-3)); }
.dvui-root .dvui-progress-fill { position:relative; background:linear-gradient(90deg,var(--_tone),color-mix(in srgb,var(--_tone) 75%,white)); transition:width var(--dvui-dur-slow) var(--dvui-ease-out); box-shadow:0 0 14px color-mix(in srgb,var(--_tone) 45%,transparent); }
.dvui-root .dvui-progress[data-tone=good] .dvui-progress-fill { background:linear-gradient(90deg,var(--dvui-good-fg,#059669),color-mix(in srgb,var(--dvui-good-fg,#059669) 75%,white)); }
.dvui-root .dvui-progress[data-tone=warn] .dvui-progress-fill { background:linear-gradient(90deg,var(--dvui-warn-fg,#d97706),color-mix(in srgb,var(--dvui-warn-fg,#d97706) 75%,white)); }
.dvui-root .dvui-progress[data-tone=bad] .dvui-progress-fill { background:linear-gradient(90deg,var(--dvui-bad-fg,#e11d48),color-mix(in srgb,var(--dvui-bad-fg,#e11d48) 75%,white)); }
.dvui-root .dvui-progress-fill[data-incomplete]::after { content:""; position:absolute; inset:0; width:42%; border-radius:inherit; background:linear-gradient(90deg,transparent,rgba(255,255,255,.45),transparent); animation:dvui-shimmer 1.8s ease-in-out infinite; }
}
.dvui-root .dvui-callout { padding:12px 14px; border-radius:var(--dvui-radius-ctl); border:1px solid var(--_border,var(--dvui-info-border,#bae6fd)); border-left-width:3px; background:color-mix(in srgb,var(--_bg,var(--dvui-info-bg,#f0f9ff)) 72%,transparent); box-shadow:0 0 0 1px var(--_border,var(--dvui-info-border,#bae6fd)),0 0 14px var(--_glow,var(--dvui-info-glow,rgba(14,165,233,.5))),0 0 36px color-mix(in srgb,var(--_glow,var(--dvui-info-glow,rgba(14,165,233,.5))) 45%,transparent); }
.dvui-root .dvui-callout[data-tone=info],.dvui-root .dvui-callout:not([data-tone]) { --_fg:var(--dvui-info-fg);--_bg:var(--dvui-info-bg);--_border:var(--dvui-info-border);--_glow:var(--dvui-info-glow) }
.dvui-root .dvui-callout[data-tone=good] { --_fg:var(--dvui-good-fg);--_bg:var(--dvui-good-bg);--_border:var(--dvui-good-border);--_glow:var(--dvui-good-glow) }
.dvui-root .dvui-callout[data-tone=warn] { --_fg:var(--dvui-warn-fg);--_bg:var(--dvui-warn-bg);--_border:var(--dvui-warn-border);--_glow:var(--dvui-warn-glow) }
.dvui-root .dvui-callout[data-tone=bad] { --_fg:var(--dvui-bad-fg);--_bg:var(--dvui-bad-bg);--_border:var(--dvui-bad-border);--_glow:var(--dvui-bad-glow) }
.dvui-root .dvui-callout-icon,.dvui-root .dvui-callout[data-tone] .dvui-callout-icon { color:var(--_fg,var(--dvui-info-fg)) !important; }
.dvui-root .dvui-table { border-radius:var(--dvui-radius-ctl); overflow:auto; box-shadow:var(--dsw-elevation-stroke); }
.dvui-root .dvui-table thead { position:sticky; top:0; z-index:1; }
.dvui-root .dvui-table thead th { letter-spacing:.035em; text-transform:uppercase; font-size:11px; color:var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-table tbody tr { transition:background-color var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-source { border:1px solid var(--dsw-alias-border-l1); border-radius:999px; transition:transform var(--dvui-dur-fast) ease-out,box-shadow var(--dvui-dur-fast) ease-out,border-color var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-source:hover { transform:translateY(-1px); border-color:var(--dvui-accent-border); box-shadow:0 4px 14px rgba(15,23,42,.12),0 0 12px var(--dvui-accent-glow); }
.dvui-root .dvui-source svg { color:var(--dvui-accent-fg); }
.dvui-root .dvui-step-dot { transition:transform var(--dvui-dur) var(--dvui-ease-spring),box-shadow var(--dvui-dur-fast) ease-out,background-color var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-step[data-status=pending] .dvui-step-dot { box-shadow:inset 0 0 0 1.5px var(--dsw-alias-border-l3); }
@supports (color: light-dark(black, white)) {
.dvui-root .dvui-step[data-status=done] .dvui-step-dot { background:var(--dvui-good-fg,#059669); box-shadow:0 0 10px var(--dvui-good-glow,rgba(16,185,129,.5)); }
.dvui-root .dvui-step[data-status=active] .dvui-step-dot { background:var(--dvui-accent-fg,#2563eb); animation:dvui-pulse-ring 1.6s ease-out infinite; }
.dvui-root .dvui-step[data-status=blocked] .dvui-step-dot { background:var(--dvui-bad-fg,#e11d48); box-shadow:0 0 12px var(--dvui-bad-glow,rgba(244,63,94,.5)); }
.dvui-root .dvui-step[data-status=active] .dvui-step-line { background:linear-gradient(var(--dvui-accent-fg,#2563eb),var(--dsw-alias-border-l2)); width:2px; }
}
.dvui-root .dvui-seg { position:relative; gap:0; padding:3px; border:1px solid var(--dsw-alias-border-l1); border-radius:10px; }
.dvui-root .dvui-seg button { position:relative; z-index:1; min-height:30px; border-radius:7px; transition:color var(--dvui-dur-fast) ease-out,background-color var(--dvui-dur-fast) ease-out,box-shadow var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-seg-indicator { position:absolute; z-index:0; top:0; left:0; width:0; border-radius:7px; background:var(--dsw-alias-bg-base); box-shadow:0 1px 3px rgba(15,23,42,.14),0 0 0 1px var(--dvui-accent-border),0 0 14px var(--dvui-accent-glow),0 0 28px color-mix(in srgb,var(--dvui-accent-glow) 45%,transparent); transition:transform var(--dvui-dur) var(--dvui-ease-spring),width var(--dvui-dur) var(--dvui-ease-spring),height var(--dvui-dur) var(--dvui-ease-spring); pointer-events:none; }
.dvui-root .dvui-seg button[aria-pressed=true] { background:transparent; color:var(--dsw-alias-label-primary); font-weight:500; box-shadow:none; }
.dvui-root .dvui-radio-dot,.dvui-root .dvui-check-box { transition:box-shadow var(--dvui-dur-fast) ease-out,background-color var(--dvui-dur-fast) ease-out,transform var(--dvui-dur) var(--dvui-ease-spring); }
.dvui-root .dvui-radio[aria-checked=true] .dvui-radio-dot { box-shadow:inset 0 0 0 5px var(--dvui-accent-fg),0 0 10px var(--dvui-accent-glow); transform:scale(1.06); }
.dvui-root .dvui-check-option[aria-checked=true] .dvui-check-box { background:var(--dvui-accent-fg) !important; box-shadow:inset 0 0 0 1.5px var(--dvui-accent-fg),0 0 10px var(--dvui-accent-glow) !important; }
.dvui-root .dvui-range::-webkit-slider-runnable-track { background:linear-gradient(to right,var(--dvui-accent-fg) var(--_dvui-fill,0%),var(--dsw-alias-bg-layer-3) var(--_dvui-fill,0%)); }
.dvui-root .dvui-range::-moz-range-progress { background:var(--dvui-accent-fg); }
.dvui-root .dvui-range::-webkit-slider-thumb { border-color:var(--dvui-accent-fg); transition:box-shadow var(--dvui-dur-fast) ease-out,transform var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-range:focus-visible::-webkit-slider-thumb { box-shadow:0 0 0 1px var(--dvui-accent-border),0 0 14px var(--dvui-accent-glow),0 0 36px color-mix(in srgb,var(--dvui-accent-glow) 45%,transparent); }
.dvui-root .dvui-switch { transition:background-color var(--dvui-dur) ease-out,box-shadow var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-switch[aria-checked=true] { background:var(--dvui-accent-fg) !important; box-shadow:0 0 14px var(--dvui-accent-glow); }
.dvui-root .dvui-switch-knob { transition:transform var(--dvui-dur) var(--dvui-ease-spring),background-color var(--dvui-dur-fast) ease-out !important; }
.dvui-root .dvui-option,.dvui-root .dvui-settled-bar,.dvui-root .dvui-button,.dvui-root .dvui-submit { transition:transform var(--dvui-dur-fast) ease-out,box-shadow var(--dvui-dur-fast) ease-out,border-color var(--dvui-dur-fast) ease-out,background-color var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-option:hover:not(:disabled),.dvui-root .dvui-settled-bar:hover { border-color:var(--dvui-accent-border); transform:translateY(-1px); box-shadow:0 4px 14px rgba(15,23,42,.1),0 0 14px var(--dvui-accent-glow); }
.dvui-root .dvui-option[aria-pressed=true],.dvui-root .dvui-option[data-selected] { border-color:var(--dvui-accent-border); background:color-mix(in srgb,var(--dvui-accent-bg) 72%,transparent); box-shadow:0 0 0 1px var(--dvui-accent-border),0 0 14px var(--dvui-accent-glow),0 0 36px color-mix(in srgb,var(--dvui-accent-glow) 45%,transparent); }
.dvui-root .dvui-input:focus-visible { border-color:var(--dvui-accent-fg); box-shadow:0 0 0 1px var(--dvui-accent-border),0 0 14px var(--dvui-accent-glow),0 0 36px color-mix(in srgb,var(--dvui-accent-glow) 45%,transparent); }
.dvui-root .dvui-chart-grid { opacity:.55; }
.dvui-root .dvui-chart-line { stroke-dasharray:1; stroke-dashoffset:1; animation:dvui-chart-draw var(--dvui-dur-slow) var(--dvui-ease-out) forwards; }
.dvui-root .dvui-chart-area { opacity:1; }
.dvui-root .dvui-chart-mark { transform-box:fill-box; transform-origin:center bottom; animation:dvui-pop var(--dvui-dur-slow) var(--dvui-ease-out) backwards; }
.dvui-root .dvui-view[data-dvui-streaming] .dvui-stack > *,.dvui-root .dvui-view[data-dvui-streaming] .dvui-row > * { animation:dvui-card-in var(--dvui-dur) var(--dvui-ease-out) backwards }
.dvui-root .dvui-view[data-dvui-streaming] .dvui-body > .dvui-stack > *,.dvui-root .dvui-view[data-dvui-streaming] .dvui-body > * { animation-delay:0s }
.dvui-root .dvui-view[data-dvui-instant] .dvui-body > .dvui-stack > *,.dvui-root .dvui-view[data-dvui-instant] .dvui-body > * { animation-delay:0s }
.dvui-root .dvui-skeleton { position:relative; display:flex; flex-direction:column; justify-content:center; gap:8px; min-width:0; padding:13px 14px 12px; overflow:hidden; border:.5px solid var(--dsw-alias-border-l1); border-radius:var(--dvui-radius-ctl); background:var(--dsw-alias-bg-layer-2); animation:dvui-card-in var(--dvui-dur) var(--dvui-ease-out) backwards }
.dvui-root .dvui-skeleton::after { content:""; position:absolute; inset:0; width:42%; border-radius:inherit; background:linear-gradient(90deg,transparent,rgba(255,255,255,.45),transparent); animation:dvui-shimmer 1.4s ease-in-out infinite; pointer-events:none }
.dvui-root .dvui-skeleton-bar { display:block; flex:none; height:10px; border-radius:999px; background:var(--dsw-alias-bg-layer-3) }
.dvui-root .dvui-skeleton[data-dvui-skeleton=metric] .dvui-skeleton-bar:last-child { height:26px }
.dvui-root .dvui-skeleton[data-dvui-skeleton=rows] .dvui-skeleton-bar { height:14px }
.dvui-root .dvui-skeleton[data-dvui-skeleton=chart] .dvui-skeleton-bar { flex:1 1 auto; height:auto; min-height:100px; border-radius:var(--dsw-radius-sm) }
@media (prefers-reduced-motion:reduce) { .dvui-root *,.dvui-root *::before,.dvui-root *::after { animation:none !important; transition:none !important; scroll-behavior:auto !important } .dvui-root .dvui-chart-line { stroke-dasharray:none !important; stroke-dashoffset:0 !important } }
.dvui-root .dvui-badge[data-tone=good] { border-color: var(--dvui-good-border); background: color-mix(in srgb, var(--dvui-good-bg) 72%, transparent); color: var(--dvui-good-fg); }
.dvui-root .dvui-badge[data-tone=warn] { border-color: var(--dvui-warn-border); background: color-mix(in srgb, var(--dvui-warn-bg) 72%, transparent); color: var(--dvui-warn-fg); }
.dvui-root .dvui-badge[data-tone=bad] { border-color: var(--dvui-bad-border); background: color-mix(in srgb, var(--dvui-bad-bg) 72%, transparent); color: var(--dvui-bad-fg); }
.dvui-root .dvui-badge[data-tone=accent] { border-color: var(--dvui-accent-border); background: color-mix(in srgb, var(--dvui-accent-bg) 72%, transparent); color: var(--dvui-accent-fg); }
.dvui-root .dvui-image { display: flex; flex-direction: column; gap: 6px; min-width: 0; margin: 0; }
.dvui-root .dvui-image-img { display: block; max-width: 100%; height: auto; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); }
.dvui-root .dvui-image-fallback { display: flex; align-items: center; justify-content: center; min-height: 96px; padding: 12px; border: .5px dashed var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; text-align: center; overflow-wrap: anywhere; }
.dvui-root .dvui-tabs { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.dvui-root .dvui-tablist { display: flex; flex-wrap: wrap; gap: 2px; padding: 3px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); }
.dvui-root .dvui-tab { flex: 0 1 auto; min-height: 28px; padding: 4px 12px; border: 0; border-radius: var(--dsw-radius-sm); background: none; font: inherit; font-size: 13px; line-height: 18px; color: var(--dsw-alias-label-secondary); cursor: pointer; overflow-wrap: anywhere; }
.dvui-root .dvui-tab:hover:not([aria-selected=true]) { color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-tab[aria-selected=true] { background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-weight: 500; box-shadow: var(--dsw-elevation-stroke); }
.dvui-root .dvui-tabpanel { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.dvui-root .dvui-tabpanel:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dvui-root .dvui-tabpanel[hidden] { display: none; }
.dvui-root .dvui-progress-segments { display: flex; gap: 2px; }
.dvui-root .dvui-progress-segments .dvui-progress-fill { min-width: 2px; box-shadow: none; }
.dvui-root .dvui-progress-segments .dvui-progress-fill[data-tone=neutral] { background: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-progress-segments .dvui-progress-fill[data-tone=good] { background: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-progress-segments .dvui-progress-fill[data-tone=warn] { background: var(--dsw-alias-state-warn-primary); }
.dvui-root .dvui-progress-segments .dvui-progress-fill[data-tone=bad] { background: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-progress-segments .dvui-progress-fill[data-tone=accent] { background: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-progress-legend { display: flex; flex-wrap: wrap; gap: 8px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-progress-legend i { display: inline-block; width: 8px; height: 8px; margin-right: 4px; border-radius: 50%; background: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-progress-legend i[data-tone=good] { background: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-progress-legend i[data-tone=warn] { background: var(--dsw-alias-state-warn-primary); }
.dvui-root .dvui-progress-legend i[data-tone=bad] { background: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-progress-legend i[data-tone=neutral] { background: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-progress-ring { align-items: center; justify-content: center; }
.dvui-root .dvui-progress-ring-figure { position: relative; display: flex; }
.dvui-root .dvui-progress-ring-track { stroke: var(--dsw-alias-bg-layer-3); }
.dvui-root .dvui-progress-ring-fill { stroke: var(--dsw-alias-state-business-primary); transition: stroke-dasharray .15s ease; }
.dvui-root .dvui-progress[data-tone=good] .dvui-progress-ring-fill { stroke: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-progress[data-tone=warn] .dvui-progress-ring-fill { stroke: var(--dsw-alias-state-warn-primary); }
.dvui-root .dvui-progress[data-tone=bad] .dvui-progress-ring-fill { stroke: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-progress-ring-value { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); font-size: 13px; line-height: 18px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-icon-action { flex: none; width: 28px; height: 28px; padding: 0; border: 0; border-radius: var(--dsw-radius-sm); background: none; color: var(--dsw-alias-label-secondary); display: flex; align-items: center; justify-content: center; cursor: pointer; }
.dvui-root .dvui-icon-action:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-card-note { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
`;
export {
  viewStyles
};
