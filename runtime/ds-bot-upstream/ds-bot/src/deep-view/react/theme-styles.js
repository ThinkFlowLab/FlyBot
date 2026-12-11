const lightPalette = `
  --dvui-accent-fg:#2563eb; --dvui-accent-bg:#eff6ff; --dvui-accent-border:#bfdbfe; --dvui-accent-glow:rgba(59,130,246,.5);
  --dvui-good-fg:#059669; --dvui-good-bg:#ecfdf5; --dvui-good-border:#a7f3d0; --dvui-good-glow:rgba(16,185,129,.5);
  --dvui-warn-fg:#d97706; --dvui-warn-bg:#fffbeb; --dvui-warn-border:#fde68a; --dvui-warn-glow:rgba(245,158,11,.5);
  --dvui-bad-fg:#e11d48; --dvui-bad-bg:#fff1f2; --dvui-bad-border:#fecdd3; --dvui-bad-glow:rgba(244,63,94,.5);
  --dvui-info-fg:#0284c7; --dvui-info-bg:#f0f9ff; --dvui-info-border:#bae6fd; --dvui-info-glow:rgba(14,165,233,.5);
  --dvui-neutral-fg:#475569; --dvui-neutral-bg:#f8fafc; --dvui-neutral-border:#cbd5e1; --dvui-neutral-glow:rgba(100,116,139,.5);
  --dvui-chart-1:#3b82f6; --dvui-chart-2:#10b981; --dvui-chart-3:#8b5cf6; --dvui-chart-4:#f59e0b;
  --dvui-chart-5:#06b6d4; --dvui-chart-6:#ec4899; --dvui-chart-7:#84cc16; --dvui-chart-8:#d946ef;
  --dvui-shadow-soft:rgba(15,23,42,.05); --dvui-shadow-lift:rgba(15,23,42,.08); --dvui-shadow-line:rgba(15,23,42,.05); --dvui-shadow-inner:rgba(255,255,255,0);
`;
const darkPalette = `
  --dvui-accent-fg:#60a5fa; --dvui-accent-bg:rgba(30,58,138,.6); --dvui-accent-border:#1d4ed8; --dvui-accent-glow:rgba(59,130,246,.7);
  --dvui-good-fg:#34d399; --dvui-good-bg:rgba(6,78,59,.6); --dvui-good-border:#047857; --dvui-good-glow:rgba(16,185,129,.7);
  --dvui-warn-fg:#fbbf24; --dvui-warn-bg:rgba(120,53,15,.6); --dvui-warn-border:#b45309; --dvui-warn-glow:rgba(245,158,11,.7);
  --dvui-bad-fg:#fb7185; --dvui-bad-bg:rgba(136,19,55,.6); --dvui-bad-border:#be123c; --dvui-bad-glow:rgba(244,63,94,.7);
  --dvui-info-fg:#38bdf8; --dvui-info-bg:rgba(12,74,110,.6); --dvui-info-border:#0369a1; --dvui-info-glow:rgba(14,165,233,.7);
  --dvui-neutral-fg:#94a3b8; --dvui-neutral-bg:rgba(15,23,42,.6); --dvui-neutral-border:#334155; --dvui-neutral-glow:rgba(100,116,139,.7);
  --dvui-chart-1:#60a5fa; --dvui-chart-2:#34d399; --dvui-chart-3:#a78bfa; --dvui-chart-4:#fbbf24;
  --dvui-chart-5:#22d3ee; --dvui-chart-6:#f472b6; --dvui-chart-7:#a3e635; --dvui-chart-8:#e879f9;
  --dvui-shadow-soft:rgba(0,0,0,.32); --dvui-shadow-lift:rgba(0,0,0,.36); --dvui-shadow-line:rgba(255,255,255,.04); --dvui-shadow-inner:rgba(255,255,255,.06);
`;
const themeStyles = `
.dvui-root {
  color-scheme: light;
  ${lightPalette}
  --dvui-radius-card:14px; --dvui-radius-ctl:8px;
  --dvui-shadow-card:0 1px 2px var(--dvui-shadow-soft),0 8px 24px var(--dvui-shadow-lift),inset 0 1px 0 var(--dvui-shadow-inner),0 0 0 .5px var(--dvui-shadow-line);
  --dvui-ease-out:cubic-bezier(.16,1,.3,1); --dvui-ease-spring:cubic-bezier(.34,1.56,.64,1);
  --dvui-dur-fast:160ms; --dvui-dur:240ms; --dvui-dur-slow:600ms;
}
.dvui-root[data-dvui-scheme=dark],
.dvui-root:is(.dark, [data-theme=dark], [data-color-scheme=dark]) {
  color-scheme: dark;
  ${darkPalette}
}
`;
export {
  themeStyles
};
