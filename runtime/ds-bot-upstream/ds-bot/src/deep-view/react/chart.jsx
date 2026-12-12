import React, { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { asText, resolve } from "../core/index.js";
import { isRecord } from "../contracts.js";
import { AskButton } from "./ask.jsx";
import { english, useViewUi } from "./ui.jsx";
const PALETTE_FALLBACKS = ["#3b82f6", "#10b981", "#8b5cf6", "#f59e0b", "#06b6d4", "#ec4899", "#84cc16", "#d946ef"];
const PALETTE = PALETTE_FALLBACKS.map((hex, index) => `var(--dvui-chart-${index + 1}, ${hex})`);
const colorAt = (index) => PALETTE[index % PALETTE.length];
const TICK = 11;
const LABEL = 12;
const SCATTER_TABLE_ROWS = 50;
const isScalar = (value) => typeof value === "string" || typeof value === "number" || typeof value === "boolean";
const textWidth = (text, size) => [...String(text)].reduce((sum, char) => sum + (char.charCodeAt(0) > 11904 ? size : size * 0.58), 0);
const fit = (text, room, size) => {
  if (textWidth(text, size) <= room) return String(text);
  let out = "";
  for (const char of String(text)) {
    if (textWidth(`${out}${char}\u2026`, size) > room) break;
    out += char;
  }
  return out === "" ? "" : `${out}\u2026`;
};
function formatNumber(value) {
  if (!Number.isFinite(value)) return asText(value);
  const abs = Math.abs(value);
  const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
  return Number(value.toFixed(digits)).toLocaleString("en-US", { maximumFractionDigits: digits });
}
const withUnit = (value, unit) => unit ? unit === "%" ? `${formatNumber(value)}%` : `${formatNumber(value)} ${unit}` : formatNumber(value);
function niceTicks(low, high) {
  let lo = low;
  let hi = high;
  if (lo === hi) {
    lo = Math.min(0, lo);
    hi = hi === 0 ? 1 : Math.max(0, hi);
  }
  if (lo === hi) hi = lo + 1;
  const raw = (hi - lo) / 4;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((scale) => scale * magnitude).find((candidate) => candidate >= raw);
  const start = Math.floor(lo / step + 1e-9) * step;
  const end = Math.ceil(hi / step - 1e-9) * step;
  const ticks = [];
  for (let value = start; value <= end + step / 2; value += step) ticks.push(Number(value.toPrecision(12)));
  return ticks;
}
function scatterDataOf(node) {
  const xKey = typeof node.xKey === "string" && node.xKey !== "" ? node.xKey : void 0;
  const yKey = typeof node.yKey === "string" && node.yKey !== "" ? node.yKey : void 0;
  const colorKey = typeof node.colorKey === "string" && node.colorKey !== "" ? node.colorKey : void 0;
  if (!xKey || !yKey || !Array.isArray(node.data)) return void 0;
  const categoryKey = colorKey ?? xKey;
  const groups = [];
  const groupIndex = /* @__PURE__ */ new Map();
  const columnSet = /* @__PURE__ */ new Set([xKey, yKey, ...colorKey ? [colorKey] : []]);
  const points = [];
  for (const item of node.data) {
    if (!isRecord(item)) continue;
    const row = {};
    for (const [key, value] of Object.entries(item)) {
      if (isScalar(value)) {
        row[key] = value;
        columnSet.add(key);
      }
    }
    const x = row[xKey];
    const y = row[yKey];
    const rawCategory = row[categoryKey];
    if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y) || !isScalar(rawCategory)) continue;
    let color = colorAt(0);
    if (colorKey !== void 0) {
      let at = groupIndex.get(rawCategory);
      if (at === void 0) {
        at = groups.length;
        groupIndex.set(rawCategory, at);
        groups.push({ label: asText(rawCategory), raw: rawCategory, color: colorAt(at) });
      }
      color = colorAt(at);
    }
    points.push({ index: points.length, x, y, rawCategory, category: asText(rawCategory), color, row });
  }
  return { xKey, yKey, ...colorKey !== void 0 ? { colorKey } : {}, categoryKey, columns: [...columnSet], points, groups };
}
function chartData(node, lookup) {
  const kind = node.kind ?? "bar";
  if (kind === "scatter") {
    const scatter = scatterDataOf(node);
    return {
      kind,
      categories: [],
      series: [],
      unit: "",
      stacked: false,
      annotations: [],
      ...scatter !== void 0 ? { scatter } : {}
    };
  }
  const categories = (Array.isArray(node.categories) ? node.categories : []).map(asText);
  const series = (Array.isArray(node.series) ? node.series : []).map((item, index) => ({
    name: typeof item?.name === "string" ? item.name : "",
    color: colorAt(index),
    type: item?.type === "line" ? "line" : "bar",
    values: categories.map((_, at) => {
      const value = Number(resolve(Array.isArray(item?.values) ? item.values[at] : void 0, lookup, 0));
      return Number.isFinite(value) ? value : 0;
    })
  }));
  const annotations = (Array.isArray(node.annotations) ? node.annotations : []).map((item) => ({
    label: asText(item?.label),
    value: typeof item?.value === "number" && Number.isFinite(item.value) ? item.value : void 0,
    category: item?.category === void 0 ? void 0 : asText(item.category)
  }));
  return {
    kind,
    categories,
    series,
    unit: typeof node.unit === "string" ? node.unit : "",
    stacked: node.stacked === true,
    target: typeof node.target === "number" && Number.isFinite(node.target) ? node.target : void 0,
    annotations
  };
}
const csvCell = (value) => /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
function chartCells({ kind, categories, series, unit, scatter }, t) {
  if (kind === "scatter" && scatter) {
    return [scatter.columns, ...scatter.points.map((point) => scatter.columns.map((col) => asText(point.row[col])))];
  }
  const head = ["", ...series.map((item, index) => item.name || (series.length === 1 ? unit || t("Value") : `${t("Series")} ${index + 1}`))];
  const rows2 = categories.map((label, at) => [label, ...series.map((item) => String(item.values[at]))]);
  return [head, ...rows2];
}
function chartCsv(data, t = english) {
  return chartCells(data, t).map((row) => row.map((cell) => csvCell(String(cell))).join(",")).join("\n");
}
const mdCell = (value) => value.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
function chartMarkdown(data, t = english) {
  const [head, ...rows2] = chartCells(data, t);
  const line = (cells) => "| " + cells.map((cell) => mdCell(String(cell))).join(" | ") + " |";
  return [line(head), line(head.map(() => "---")), ...rows2.map(line)].join("\n");
}
function valueAxis(values, zero) {
  const finite = values.length > 0 ? values : [0];
  const low = Math.min(...finite);
  const high = Math.max(...finite);
  if (zero) return niceTicks(Math.min(0, low), Math.max(0, high));
  const pad = (high - low) * 0.1 || Math.abs(high) * 0.1 || 1;
  return niceTicks(low - pad, high + pad);
}
function waterfall(data, width, active) {
  const { categories, series, unit, target, annotations } = data;
  const deltas = series[0]?.values ?? [];
  const from = [];
  const running = [];
  let at = 0;
  for (const delta of deltas) {
    from.push(at);
    at += delta;
    running.push(at);
  }
  const levels = [0, ...from, ...running, ...target === void 0 ? [] : [target]];
  for (const annotation of annotations) if (annotation.value !== void 0) levels.push(annotation.value);
  const ticks = niceTicks(Math.min(...levels), Math.max(...levels));
  const lo = ticks[0];
  const hi = ticks.at(-1);
  const left = Math.ceil(Math.max(...ticks.map((tick) => textWidth(withUnit(tick, unit), TICK)), 0)) + 12;
  const top = 12;
  const height = 216;
  const bottom = 28;
  const plot = { x: left, y: top, w: Math.max(40, width - left - 6), h: height - top - bottom };
  const y = (value) => plot.y + plot.h - (value - lo) / (hi - lo) * plot.h;
  const band = plot.w / Math.max(1, categories.length);
  const barW = Math.max(2, Math.min(band * 0.6, 56));
  const parts = [];
  for (const tick of ticks) {
    parts.push(<line key={`g${tick}`} className="dvui-chart-grid" x1={plot.x} x2={plot.x + plot.w} y1={y(tick)} y2={y(tick)} />);
    parts.push(<text key={`t${tick}`} className="dvui-chart-tick" x={plot.x - 8} y={y(tick) + 4} textAnchor="end">{withUnit(tick, unit)}</text>);
  }
  const points = [];
  const hits = [];
  categories.forEach((label, index) => {
    const start = from[index] ?? 0;
    const end = running[index] ?? 0;
    const cx = plot.x + band * index + band / 2;
    const x = cx - barW / 2;
    const tall = Math.max(1, Math.abs(y(end) - y(start)));
    parts.push(<rect key={`w${index}`} className="dvui-chart-mark" data-dim={active !== null && active !== index ? "" : void 0} x={x} y={Math.min(y(start), y(end))} width={barW} height={tall} rx={Math.min(4, barW / 2, tall)} style={{ fill: end >= start ? "var(--dvui-good-fg)" : "var(--dvui-bad-fg)" }} />);
    if (index < categories.length - 1) parts.push(<line key={`c${index}`} className="dvui-chart-guide" x1={x + barW} x2={cx + band - barW / 2} y1={y(end)} y2={y(end)} />);
    parts.push(<text key={`wl${index}`} className="dvui-chart-label" x={cx} y={height - 8} textAnchor="middle">{fit(label, band - 4, LABEL)}</text>);
    points.push({ x: cx, y: y(Math.max(start, end)) });
    hits.push({ x: plot.x + band * index, y: plot.y, w: band, h: plot.h });
  });
  if (target !== void 0) {
    parts.push(<line key="target" className="dvui-chart-target" x1={plot.x} x2={plot.x + plot.w} y1={y(target)} y2={y(target)} />);
    parts.push(<text key="target-label" className="dvui-chart-annotation" x={plot.x + plot.w} y={y(target) - 5} textAnchor="end">{fit(withUnit(target, unit), plot.w, TICK)}</text>);
  }
  annotations.forEach((annotation, index) => {
    const pos = annotation.category === void 0 ? -1 : categories.indexOf(annotation.category);
    const ax = pos >= 0 ? plot.x + band * pos + band / 2 : plot.x + plot.w / 2;
    const value = annotation.value ?? hi;
    parts.push(<circle key={`an${index}`} className="dvui-chart-annotation-dot" cx={ax} cy={y(value)} r={3.5} />);
    const room = plot.x + plot.w - (ax + 7);
    const flip = room < 40;
    parts.push(<text key={`at${index}`} className="dvui-chart-annotation" x={flip ? ax - 7 : ax + 7} y={y(value) - 6} textAnchor={flip ? "end" : void 0}>{fit(annotation.label, Math.max(40, flip ? ax - 7 - plot.x : room), TICK)}</text>);
  });
  return { parts, height, points, hits, values: deltas, total: running.at(-1) ?? 0 };
}
function columns(data, width, active, shown, gradientId = "dvui-area") {
  const { categories, series, unit, kind, stacked, target, annotations } = data;
  const visible = series.filter((_, index) => shown[index]);
  const barSeries = visible.filter((item) => item.type !== "line");
  const lineSeries = visible.filter((item) => item.type === "line");
  const stackedKind = stacked && (kind === "bar" || kind === "area");
  const extents = [...visible.flatMap((item) => item.values), ...target === void 0 ? [] : [target]];
  for (const annotation of annotations) if (annotation.value !== void 0) extents.push(annotation.value);
  const stacks = categories.map(() => ({ positive: 0, negative: 0, peak: 0 }));
  if (stackedKind) {
    for (const item of barSeries) {
      item.values.forEach((value, at) => {
        if (kind === "area") {
          stacks[at].peak += value;
          extents.push(stacks[at].peak);
        } else if (value >= 0) {
          stacks[at].positive += value;
          extents.push(stacks[at].positive);
        } else {
          stacks[at].negative += value;
          extents.push(stacks[at].negative);
        }
      });
    }
  }
  const ticks = valueAxis(extents, kind !== "line");
  const lo = ticks[0];
  const hi = ticks.at(-1);
  const left = Math.ceil(Math.max(...ticks.map((tick) => textWidth(withUnit(tick, unit), TICK)))) + 12;
  const top = 12;
  const height = 216;
  const bottom = 28;
  const plot = { x: left, y: top, w: Math.max(40, width - left - 6), h: height - top - bottom };
  const y = (value) => plot.y + plot.h - (value - lo) / (hi - lo) * plot.h;
  const band = plot.w / Math.max(1, categories.length);
  const xs = categories.map((_, at) => plot.x + band * at + band / 2);
  const parts = [];
  for (const tick of ticks) {
    parts.push(<line key={`g${tick}`} className="dvui-chart-grid" x1={plot.x} x2={plot.x + plot.w} y1={y(tick)} y2={y(tick)} />);
    parts.push(<text key={`t${tick}`} className="dvui-chart-tick" x={plot.x - 8} y={y(tick) + 4} textAnchor="end">{withUnit(tick, unit)}</text>);
  }
  const points = [];
  categories.forEach((label, at) => {
    const cx = xs[at];
    parts.push(<text key={`c${at}`} className="dvui-chart-label" x={cx} y={height - 8} textAnchor="middle">{fit(label, band - 4, LABEL)}</text>);
    const topVal = stackedKind ? Math.max(0, stacks[at].positive, stacks[at].peak, ...visible.map((item) => item.values[at]), lo) : Math.max(...visible.map((item) => item.values[at]), lo);
    points.push({ x: cx, y: y(topVal) });
  });
  if (kind === "histogram") {
    const zero = y(Math.max(lo, Math.min(0, hi)));
    categories.forEach((_, at) => visible.forEach((item, row) => {
      const value = item.values[at];
      parts.push(<rect key={`h${at}-${row}`} className="dvui-chart-mark" data-dim={active !== null && active !== at ? "" : void 0} x={plot.x + band * at} y={Math.min(y(value), zero)} width={band} height={Math.max(1, Math.abs(y(value) - zero))} style={{ fill: item.color }} />);
    }));
  } else if (kind === "bar" && stacked) {
    const group = Math.min(band * 0.68, 44);
    categories.forEach((_, at) => {
      let positive = 0;
      let negative = 0;
      barSeries.forEach((item, row) => {
        const value = item.values[at];
        const from = value >= 0 ? positive : negative;
        const to = from + value;
        if (value >= 0) positive = to;
        else negative = to;
        parts.push(<rect key={`s${at}-${row}`} className="dvui-chart-mark" data-dim={active !== null && active !== at ? "" : void 0} x={plot.x + band * at + (band - group) / 2} y={Math.min(y(from), y(to))} width={group} height={Math.max(1, Math.abs(y(to) - y(from)))} style={{ fill: item.color }} />);
      });
    });
  } else if (kind === "bar") {
    const bars = barSeries;
    const group = Math.min(band * 0.68, bars.length * 44);
    const gap = bars.length > 1 ? 3 : 0;
    const barW = Math.max(2, (group - gap * (bars.length - 1)) / Math.max(1, bars.length));
    const zero = y(Math.max(lo, Math.min(0, hi)));
    categories.forEach((_, at) => bars.forEach((item, row) => {
      const value = item.values[at];
      const x = plot.x + band * at + (band - group) / 2 + row * (barW + gap);
      const top2 = Math.min(y(value), zero);
      const tall = Math.max(1, Math.abs(y(value) - zero));
      const r = Math.min(5, barW / 2, tall);
      const d = value >= 0 ? `M${x},${top2 + tall}V${top2 + r}q0,-${r} ${r},-${r}h${barW - 2 * r}q${r},0 ${r},${r}V${top2 + tall}z` : `M${x},${top2}V${top2 + tall - r}q0,${r} ${r},${r}h${barW - 2 * r}q${r},0 ${r},-${r}V${top2}z`;
      parts.push(<path key={`b${at}-${row}`} className="dvui-chart-mark" data-dim={active !== null && active !== at ? "" : void 0} d={d} style={{ fill: item.color }} />);
    }));
    lineSeries.forEach((item, row) => {
      const line = item.values.map((value, at) => `${at === 0 ? "M" : "L"}${xs[at]},${y(value)}`).join("");
      parts.push(<path key={`cl${row}`} className="dvui-chart-line" d={line} pathLength={1} style={{ stroke: item.color }} />);
      item.values.forEach((value, at) => parts.push(<circle key={`cp${row}-${at}`} className="dvui-chart-dot" cx={xs[at]} cy={y(value)} r={active === at ? 4.5 : 3} style={{ fill: item.color }} />));
    });
    if (active !== null) parts.unshift(<line key="guide" className="dvui-chart-guide" x1={xs[active]} x2={xs[active]} y1={plot.y} y2={plot.y + plot.h} />);
  } else {
    const running = categories.map(() => 0);
    const base = y(Math.max(lo, Math.min(0, hi)));
    visible.forEach((item, row) => {
      const stacksUp = stackedKind && item.type !== "line";
      const values = stacksUp ? item.values.map((value, at) => running[at] + value) : item.values;
      const line = values.map((value, at) => `${at === 0 ? "M" : "L"}${xs[at]},${y(value)}`).join("");
      if (kind === "area") {
        const id = `${gradientId}-area-${row}`;
        parts.push(<linearGradient key={`area-grad-${row}`} id={id} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={item.color} stopOpacity={0.32} /><stop offset="100%" stopColor={item.color} stopOpacity={0} /></linearGradient>);
        const floor = stacksUp ? `L${running.map((value, at) => `${xs[at]},${y(value)}`).reverse().join("L")}z` : `L${xs.at(-1)},${base}L${xs[0]},${base}z`;
        parts.push(<path key={`a${row}`} className="dvui-chart-area" d={`${line}${floor}`} style={{ fill: `url(#${id})` }} />);
      }
      parts.push(<path key={`l${row}`} className="dvui-chart-line" d={line} pathLength={1} style={{ stroke: item.color }} />);
      values.forEach((value, at) => parts.push(<circle key={`p${row}-${at}`} className="dvui-chart-dot" cx={xs[at]} cy={y(value)} r={active === at ? 4.5 : 3} style={{ fill: item.color }} />));
      if (stacksUp) item.values.forEach((value, at) => {
        running[at] = running[at] + value;
      });
    });
    if (active !== null) parts.unshift(<line key="guide" className="dvui-chart-guide" x1={xs[active]} x2={xs[active]} y1={plot.y} y2={plot.y + plot.h} />);
  }
  if (kind === "bar" && stacked) {
    lineSeries.forEach((item, row) => {
      const line = item.values.map((value, at) => `${at === 0 ? "M" : "L"}${xs[at]},${y(value)}`).join("");
      parts.push(<path key={`cl${row}`} className="dvui-chart-line" d={line} pathLength={1} style={{ stroke: item.color }} />);
      item.values.forEach((value, at) => parts.push(<circle key={`cp${row}-${at}`} className="dvui-chart-dot" cx={xs[at]} cy={y(value)} r={active === at ? 4.5 : 3} style={{ fill: item.color }} />));
    });
  }
  if (target !== void 0) {
    parts.push(<line key="target" className="dvui-chart-target" x1={plot.x} x2={plot.x + plot.w} y1={y(target)} y2={y(target)} />);
    parts.push(<text key="target-label" className="dvui-chart-annotation" x={plot.x + plot.w} y={y(target) - 5} textAnchor="end">{fit(withUnit(target, unit), plot.w, TICK)}</text>);
  }
  annotations.forEach((annotation, index) => {
    const at = annotation.category === void 0 ? -1 : categories.indexOf(annotation.category);
    const x = at >= 0 ? xs[at] : plot.x + plot.w / 2;
    const value = annotation.value ?? hi;
    parts.push(<circle key={`an${index}`} className="dvui-chart-annotation-dot" cx={x} cy={y(value)} r={3.5} />);
    const room = plot.x + plot.w - (x + 7);
    const flip = room < 40;
    parts.push(<text key={`at${index}`} className="dvui-chart-annotation" x={flip ? x - 7 : x + 7} y={y(value) - 6} textAnchor={flip ? "end" : void 0}>{fit(annotation.label, Math.max(40, flip ? x - 7 - plot.x : room), TICK)}</text>);
  });
  return { parts, height, points, hits: categories.map((_, at) => ({ x: plot.x + band * at, y: plot.y, w: band, h: plot.h })) };
}
function rows(data, width, active, shown) {
  const { categories, series, unit, stacked, target, annotations } = data;
  const visible = series.filter((_, index) => shown[index]);
  const barSeries = visible.filter((item) => item.type !== "line");
  const lineSeries = visible.filter((item) => item.type === "line");
  const stack = categories.map(() => ({ positive: 0, negative: 0 }));
  const segments = categories.map(() => []);
  const extents = [...visible.flatMap((item) => item.values), ...target === void 0 ? [] : [target]];
  for (const annotation of annotations) if (annotation.value !== void 0) extents.push(annotation.value);
  if (stacked) {
    barSeries.forEach((item) => item.values.forEach((value, at) => {
      const from = value >= 0 ? stack[at].positive : stack[at].negative;
      const to = from + value;
      if (value >= 0) stack[at].positive = to;
      else stack[at].negative = to;
      segments[at].push({ from, to });
      extents.push(to);
    }));
  }
  const ticks = valueAxis(extents, true);
  const lo = ticks[0];
  const hi = ticks.at(-1);
  const labelW = Math.min(width * 0.38, Math.ceil(Math.max(...categories.map((label) => textWidth(label, LABEL)), 0)) + 12);
  const valueW = Math.ceil(Math.max(...extents.map((value) => textWidth(withUnit(value, unit), LABEL)), 0)) + 14;
  const barH = 18;
  const rowH = stacked || barSeries.length === 0 ? 12 + barH : 12 + barSeries.length * barH + (barSeries.length - 1) * 3;
  const top = 6;
  const height = top + rowH * categories.length + 26;
  const plot = { x: labelW, y: top, w: Math.max(40, width - labelW - valueW), h: rowH * categories.length };
  const x = (value) => plot.x + (value - lo) / (hi - lo) * plot.w;
  const parts = [];
  for (const tick of ticks) {
    parts.push(<line key={`g${tick}`} className="dvui-chart-grid" x1={x(tick)} x2={x(tick)} y1={plot.y} y2={plot.y + plot.h} />);
    parts.push(<text key={`t${tick}`} className="dvui-chart-tick" x={x(tick)} y={height - 6} textAnchor="middle">{withUnit(tick, unit)}</text>);
  }
  const points = [];
  const zero = x(Math.max(lo, Math.min(0, hi)));
  const mid = (at) => plot.y + rowH * at + 6 + (rowH - 12) / 2 + 2;
  categories.forEach((label, at) => {
    const rowY = plot.y + rowH * at + 6;
    parts.push(<text key={`c${at}`} className="dvui-chart-label" x={labelW - 10} y={rowY + (rowH - 12) / 2 + 4} textAnchor="end">{fit(label, labelW - 12, LABEL)}</text>);
    if (stacked) {
      const by = rowY + (rowH - 12 - barH) / 2;
      segments[at].forEach((segment, row) => {
        const from = x(segment.from);
        const to = x(segment.to);
        const left = Math.min(from, to);
        const long = Math.max(1, Math.abs(to - from));
        parts.push(<rect key={`sb${at}-${row}`} className="dvui-chart-mark" data-dim={active !== null && active !== at ? "" : void 0} x={left} y={by} width={long} height={barH} style={{ fill: barSeries[row].color }} />);
      });
      const total = stack[at].positive + stack[at].negative;
      const forward = total >= 0;
      const end = x(forward ? stack[at].positive : stack[at].negative);
      parts.push(<text key={`sv${at}`} className="dvui-chart-value" x={forward ? end + 6 : end - 6} y={by + barH - 4} textAnchor={forward ? void 0 : "end"}>{withUnit(total, unit)}</text>);
    } else {
      barSeries.forEach((item, row) => {
        const value = item.values[at];
        const by = rowY + row * (barH + 3);
        const left = Math.min(x(value), zero);
        const long = Math.max(1, Math.abs(x(value) - zero));
        parts.push(<rect key={`b${at}-${row}`} className="dvui-chart-mark" data-dim={active !== null && active !== at ? "" : void 0} x={left} y={by} width={long} height={barH} rx={Math.min(5, long / 2)} style={{ fill: item.color }} />);
        parts.push(<text key={`v${at}-${row}`} className="dvui-chart-value" x={left + long + 6} y={by + barH - 4}>{withUnit(value, unit)}</text>);
      });
    }
    points.push({ x: Math.max(...visible.map((item) => x(item.values[at])), zero, stacked ? x(stack[at].positive) : -Infinity), y: rowY });
  });
  lineSeries.forEach((item, row) => {
    const line = item.values.map((value, at) => `${at === 0 ? "M" : "L"}${x(value)},${mid(at)}`).join("");
    parts.push(<path key={`hl${row}`} className="dvui-chart-line" d={line} pathLength={1} style={{ stroke: item.color }} />);
    item.values.forEach((value, at) => parts.push(<circle key={`hp${row}-${at}`} className="dvui-chart-dot" cx={x(value)} cy={mid(at)} r={active === at ? 4.5 : 3} style={{ fill: item.color }} />));
  });
  if (target !== void 0) {
    parts.push(<line key="target" className="dvui-chart-target" x1={x(target)} x2={x(target)} y1={plot.y} y2={plot.y + plot.h} />);
    parts.push(<text key="target-label" className="dvui-chart-annotation" x={x(target)} y={plot.y - 2} textAnchor="middle">{fit(withUnit(target, unit), plot.w, TICK)}</text>);
  }
  annotations.forEach((annotation, index) => {
    const at = annotation.category === void 0 ? -1 : categories.indexOf(annotation.category);
    const cy = at >= 0 ? mid(at) : plot.y + plot.h / 2;
    const value = annotation.value ?? hi;
    const ax = x(value);
    parts.push(<circle key={`an${index}`} className="dvui-chart-annotation-dot" cx={ax} cy={cy} r={3.5} />);
    const room = plot.x + plot.w - (ax + 7);
    const flip = room < 40;
    parts.push(<text key={`at${index}`} className="dvui-chart-annotation" x={flip ? ax - 7 : ax + 7} y={cy - 6} textAnchor={flip ? "end" : void 0}>{fit(annotation.label, Math.max(40, flip ? ax - 7 - plot.x : room), TICK)}</text>);
  });
  return { parts, height, points, hits: categories.map((_, at) => ({ x: 0, y: plot.y + rowH * at, w: width, h: rowH })) };
}
function sparkline({ categories, series }, width) {
  const values = series.flatMap((item) => item.values);
  const numbers = values.length > 0 ? values : [0];
  const low = Math.min(...numbers);
  const high = Math.max(...numbers);
  const spansZero = low < 0 && high > 0;
  const room = (high - low) * 0.1 || Math.abs(high) * 0.1 || 1;
  const lo = spansZero ? Math.min(0, low) : low - room;
  const hi = spansZero ? Math.max(0, high) : high + room;
  const span = hi - lo || 1;
  const height = 44;
  const pad = 4;
  const plot = { x: pad, y: pad, w: Math.max(20, width - pad * 2), h: height - pad * 2 };
  const count = categories.length;
  const xs = categories.map((_, at) => count <= 1 ? plot.x + plot.w / 2 : plot.x + plot.w * at / (count - 1));
  const y = (value) => plot.y + plot.h - (value - lo) / span * plot.h;
  const parts = [];
  series.forEach((item, row) => {
    const line = item.values.map((value, at) => `${at === 0 ? "M" : "L"}${xs[at]},${y(value)}`).join("");
    parts.push(<path key={`sl${row}`} className="dvui-chart-line" d={line} pathLength={1} style={{ stroke: item.color }} />);
  });
  const first = series[0];
  if (first !== void 0 && count > 0) parts.push(<circle key="sdot" className="dvui-chart-dot" cx={xs[count - 1]} cy={y(first.values[count - 1] ?? 0)} r={3} style={{ fill: first.color }} />);
  return { parts, height, points: xs.map((x, at) => ({ x, y: y(series[0]?.values[at] ?? 0) })), hits: [] };
}
function donut({ series }, width, active, hover) {
  const values = (series[0]?.values ?? []).map((value) => Math.max(0, value));
  const total = values.reduce((sum, value) => sum + value, 0);
  const size = Math.min(188, Math.max(132, width * 0.44));
  const r = size / 2;
  const inner = r * 0.62;
  const cx = r;
  const cy = r;
  const parts = [];
  const points = [];
  let angle = -Math.PI / 2;
  values.forEach((value, at) => {
    const sweep = total > 0 ? value / total * Math.PI * 2 : 0;
    const end = angle + sweep;
    const mid = angle + sweep / 2;
    points.push({ x: cx + Math.cos(mid) * (r - (r - inner) / 2), y: cy + Math.sin(mid) * (r - (r - inner) / 2) });
    if (sweep > 0) {
      const large = sweep > Math.PI ? 1 : 0;
      const full = sweep >= Math.PI * 2 - 1e-6;
      const p = (radius, theta) => `${cx + Math.cos(theta) * radius},${cy + Math.sin(theta) * radius}`;
      const d = full ? `M${p(r, angle)}A${r},${r} 0 1 1 ${p(r, angle + Math.PI)}A${r},${r} 0 1 1 ${p(r, angle)}M${p(inner, angle)}A${inner},${inner} 0 1 0 ${p(inner, angle + Math.PI)}A${inner},${inner} 0 1 0 ${p(inner, angle)}z` : `M${p(r, angle)}A${r},${r} 0 ${large} 1 ${p(r, end)}L${p(inner, end)}A${inner},${inner} 0 ${large} 0 ${p(inner, angle)}z`;
      parts.push(<path key={`s${at}`} className="dvui-chart-mark" data-dim={active !== null && active !== at ? "" : void 0} d={d} fillRule="evenodd" style={{ fill: colorAt(at) }} onPointerEnter={() => hover(at)} />);
    }
    angle = end;
  });
  return { parts, height: size, size, points, total, values, hits: [] };
}
function scatterPlot(scatter, width, active, selected, editable, hover, onPick) {
  const xTicks = valueAxis(scatter.points.map((pt) => pt.x), false);
  const yTicks = valueAxis(scatter.points.map((pt) => pt.y), false);
  const xLo = xTicks[0];
  const xHi = xTicks.at(-1);
  const yLo = yTicks[0];
  const yHi = yTicks.at(-1);
  const left = Math.ceil(Math.max(...yTicks.map((tick) => textWidth(formatNumber(tick), TICK)), 0)) + 14;
  const top = 22;
  const height = 236;
  const bottom = 36;
  const right = 14;
  const plot = { x: left, y: top, w: Math.max(48, width - left - right), h: height - top - bottom };
  const px = (value) => plot.x + (value - xLo) / (xHi - xLo || 1) * plot.w;
  const py = (value) => plot.y + plot.h - (value - yLo) / (yHi - yLo || 1) * plot.h;
  const parts = [];
  for (const tick of yTicks) {
    parts.push(<line key={`gy${tick}`} className="dvui-chart-grid" x1={plot.x} x2={plot.x + plot.w} y1={py(tick)} y2={py(tick)} />);
    parts.push(<text key={`ty${tick}`} className="dvui-chart-tick" x={plot.x - 8} y={py(tick) + 4} textAnchor="end">{formatNumber(tick)}</text>);
  }
  for (const tick of xTicks) {
    parts.push(<line key={`gx${tick}`} className="dvui-chart-grid" x1={px(tick)} x2={px(tick)} y1={plot.y} y2={plot.y + plot.h} />);
    parts.push(<text key={`tx${tick}`} className="dvui-chart-tick" x={px(tick)} y={plot.y + plot.h + 15} textAnchor="middle">{formatNumber(tick)}</text>);
  }
  parts.push(<text key="ylabel" className="dvui-chart-tick" x={plot.x} y={12} textAnchor="start">{fit(scatter.yKey, plot.w, TICK)}</text>);
  parts.push(<text key="xlabel" className="dvui-chart-tick" x={plot.x + plot.w / 2} y={height - 4} textAnchor="middle">{fit(scatter.xKey, plot.w, TICK)}</text>);
  const selectedSet = new Set(selected);
  const hasSelection = selectedSet.size > 0;
  const points = [];
  scatter.points.forEach((pt) => {
    const cx = px(pt.x);
    const cy = py(pt.y);
    points.push({ x: cx, y: cy });
    const isSelected = selectedSet.has(pt.rawCategory);
    const isActive = active === pt.index;
    const dimmed = hasSelection && !isSelected || !hasSelection && active !== null && !isActive;
    parts.push(
      <circle
        key={`sp${pt.index}`}
        className={`dvui-chart-dot dvui-chart-scatter-point${isSelected ? " dvui-chart-scatter-selected" : ""}`}
        data-dim={dimmed ? "" : void 0}
        cx={cx}
        cy={cy}
        r={isActive || isSelected ? 6 : 4.5}
        style={{ fill: pt.color }}
        onPointerEnter={() => hover(pt.index)}
        onClick={(event) => {
          event.stopPropagation();
          hover(pt.index);
          if (editable) onPick(pt.rawCategory);
        }}
      />
    );
  });
  return { parts, height, points, hits: [] };
}
function useWidth(box, initial) {
  const [width, setWidth] = useState(initial);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node || typeof ResizeObserver !== "function") return void 0;
    const measure = () => {
      const next = Math.round(node.clientWidth);
      if (next > 0) setWidth(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [box]);
  return width;
}
function ChartTable({ data, t = english, ask }) {
  const { kind, categories, series, unit, scatter } = data;
  if (kind === "scatter" && scatter) {
    const shownRows = scatter.points.slice(0, SCATTER_TABLE_ROWS);
    return <div className="dvui-table">
      <table>
        <thead>
          <tr>
            {scatter.columns.map((col) => <th key={col} scope="col" className={col === scatter.xKey || col === scatter.yKey ? "dvui-num" : void 0}>{col}</th>)}
            {ask ? <th scope="col" className="dvui-ask-cell" /> : null}
          </tr>
        </thead>
        <tbody>
          {shownRows.map((pt, at) => {
      const rowElement2 = {
        label: pt.category,
        value: scatter.columns.map((col) => `${col} ${asText(pt.row[col])}`).join(" \xB7 ")
      };
      return <tr key={at}>
              {scatter.columns.map((col) => <td key={col} className={typeof pt.row[col] === "number" ? "dvui-num" : void 0}>{asText(pt.row[col])}</td>)}
              {ask ? <td className="dvui-ask-cell"><AskButton ask={ask} element={rowElement2} t={t} /></td> : null}
            </tr>;
    })}
        </tbody>
      </table>
      {scatter.points.length > SCATTER_TABLE_ROWS ? <p className="dvui-caption">{t("Showing {shown} of {n} rows", { shown: SCATTER_TABLE_ROWS, n: scatter.points.length })}</p> : null}
    </div>;
  }
  const heads = series.map((item, index) => item.name || (series.length === 1 ? unit || t("Value") : `${t("Series")} ${index + 1}`));
  const rowElement = (at) => ({
    label: categories[at] ?? "",
    value: series.map((item, index) => `${heads[index]} ${withUnit(item.values[at], series.length === 1 && !item.name ? "" : unit)}`).join(" \xB7 ")
  });
  return <div className="dvui-table"><table><thead><tr><th scope="col" />{heads.map((head, index) => <th key={index} scope="col" className="dvui-num">{head}</th>)}{ask ? <th scope="col" className="dvui-ask-cell" /> : null}</tr></thead><tbody>{categories.map((label, at) => <tr key={`${at}-${label}`}><th scope="row">{label}</th>{series.map((item, index) => <td key={index} className="dvui-num">{withUnit(item.values[at], series.length === 1 && !item.name ? "" : unit)}</td>)}{ask ? <td className="dvui-ask-cell"><AskButton ask={ask} element={rowElement(at)} t={t} /></td> : null}</tr>)}</tbody></table></div>;
}
const INLINE_STYLE_PROPS = ["fill", "stroke", "stroke-width", "stroke-dasharray", "opacity", "fill-opacity", "font-size", "font-family", "font-weight"];
function saveImage(svg, name) {
  if (!svg || typeof document === "undefined" || typeof getComputedStyle !== "function") return;
  const clone = svg.cloneNode(true);
  const live = [svg, ...svg.querySelectorAll("*")];
  const copyNodes = [clone, ...clone.querySelectorAll("*")];
  live.forEach((node, index) => {
    const style = getComputedStyle(node);
    copyNodes[index].setAttribute("style", INLINE_STYLE_PROPS.map((prop) => `${prop}:${style.getPropertyValue(prop)}`).join(";"));
  });
  const width = Number(svg.getAttribute("width")) || 520;
  const height = Number(svg.getAttribute("height")) || 220;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  const page = getComputedStyle(document.body);
  const background = page.getPropertyValue("--dv-main").trim() || page.getPropertyValue("--bt-main").trim() || page.backgroundColor || "#ffffff";
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)], { type: "image/svg+xml" }));
  const image = new Image();
  image.onload = () => {
    const scale = 2;
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(width * scale);
    canvas.height = Math.ceil(height * scale);
    const paint = canvas.getContext("2d");
    if (paint) {
      paint.fillStyle = background;
      paint.fillRect(0, 0, canvas.width, canvas.height);
      paint.drawImage(image, 0, 0, canvas.width, canvas.height);
    }
    URL.revokeObjectURL(url);
    canvas.toBlob((blob) => {
      if (!blob) return;
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }, "image/png");
  };
  image.onerror = () => URL.revokeObjectURL(url);
  image.src = url;
}
function WidgetChart({ node, lookup, selected: selectedProp, setInput, editable = false, registerChart, refreshCharts, t: tProp, ask }) {
  const ui = useViewUi();
  const t = tProp ?? ui.t ?? english;
  const data = chartData(node, lookup);
  const { kind, categories, series, unit, scatter } = data;
  const box = useRef(null);
  const svgRef = useRef(null);
  const width = useWidth(box, 520);
  const [active, setActive] = useState(null);
  const [hidden, setHidden] = useState([]);
  const [asTable, setAsTable] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef(void 0);
  useEffect(() => () => {
    if (copyTimer.current !== void 0) clearTimeout(copyTimer.current);
  }, []);
  const labelId = useId();
  const gradientId = useId().replace(/:/g, "");
  const menuKey = useId();
  const table = useRef(asTable);
  table.current = asTable;
  const isScatter = kind === "scatter" && scatter !== void 0;
  const selectedList = isScatter ? (Array.isArray(selectedProp) ? selectedProp : []).filter(isScalar) : [];
  const toggleCategory = (raw) => {
    if (!isScatter || !editable || !node.id || !setInput) return;
    const next = selectedList.some((item) => item === raw) ? selectedList.filter((item) => item !== raw) : [...selectedList, raw];
    setInput(node.id, next);
  };
  const clearSelection = () => {
    if (!isScatter || !editable || !node.id || !setInput || selectedList.length === 0) return;
    setInput(node.id, []);
  };
  const validHidden = hidden.filter((index) => index < series.length);
  const shown = series.map((_, index) => !validHidden.includes(index));
  if (series.length > 0 && !shown.some(Boolean)) shown.fill(true);
  const label = typeof node.caption === "string" && node.caption !== "" ? node.caption : t("Chart");
  const isDonut = kind === "donut";
  const legendBeside = isDonut && width >= 360;
  const count = isScatter ? scatter.points.length : categories.length;
  const safeActive = active !== null && active >= 0 && active < count ? active : null;
  const drawn = isScatter ? scatterPlot(scatter, width, safeActive, selectedList, editable, setActive, toggleCategory) : isDonut ? donut(data, legendBeside ? width - 200 : width, safeActive, setActive) : kind === "sparkline" ? sparkline(data, width) : kind === "hbar" ? rows(data, width, safeActive, shown) : kind === "waterfall" ? waterfall(data, width, safeActive) : columns(data, width, safeActive, shown, gradientId);
  const svgWidth = isDonut ? drawn.size : width;
  const move = (event) => {
    const keys = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
    if (event.key === "Escape") {
      if (safeActive !== null) setActive(null);
      else clearSelection();
      return;
    }
    if (isScatter && (event.key === "Enter" || event.key === " ") && safeActive !== null && scatter.points[safeActive]) {
      event.preventDefault();
      toggleCategory(scatter.points[safeActive].rawCategory);
      return;
    }
    if (keys[event.key] === void 0 || count === 0) return;
    event.preventDefault();
    setActive((current) => current === null || current < 0 || current >= count ? 0 : (current + keys[event.key] + count) % count);
  };
  const point = safeActive === null ? null : drawn.points[safeActive];
  const scatterPoint = isScatter && safeActive !== null ? scatter.points[safeActive] : void 0;
  const share = (at) => unit === "%" ? withUnit(drawn.values[at], unit) : `${withUnit(drawn.values[at], unit)} \xB7 ${drawn.total > 0 ? Math.round(drawn.values[at] / drawn.total * 100) : 0}%`;
  const tipRows = safeActive === null || isDonut ? [] : isScatter && scatterPoint ? [
    { color: scatterPoint.color, name: scatter.xKey, value: formatNumber(scatterPoint.x) },
    { color: scatterPoint.color, name: scatter.yKey, value: formatNumber(scatterPoint.y) }
  ] : series.filter((_, index) => shown[index]).map((item) => ({ color: item.color, name: item.name, value: withUnit(item.values[safeActive], unit) }));
  const tipTitle = safeActive === null ? "" : isScatter && scatterPoint ? scatter.colorKey ? `${scatter.colorKey}: ${scatterPoint.category}` : scatterPoint.category : categories[safeActive] ?? "";
  const tipStyle = point ? {
    left: point.x,
    top: point.y,
    "--_dvui-tip-x": point.x < 72 ? "0%" : point.x > svgWidth - 72 ? "-100%" : "-50%",
    "--_dvui-tip-y": point.y < 44 ? "12px" : "calc(-100% - 8px)"
  } : void 0;
  const copy = () => {
    void navigator.clipboard?.writeText(chartCsv(data, t)).then(() => {
      if (copyTimer.current !== void 0) clearTimeout(copyTimer.current);
      setCopied(true);
      copyTimer.current = setTimeout(() => {
        copyTimer.current = void 0;
        setCopied(false);
      }, 1200);
    }).catch(() => {
    });
  };
  const toggleTable = () => {
    table.current = !table.current;
    setAsTable(table.current);
  };
  const save = () => {
    if (svgRef.current) saveImage(svgRef.current, "chart.png");
  };
  const action = useRef({ label: null, asTable: false, toggleTable, copy, save });
  action.current = { label: typeof node.caption === "string" && node.caption !== "" ? node.caption : null, get asTable() {
    return table.current;
  }, toggleTable, copy, save };
  useLayoutEffect(() => registerChart?.(menuKey, { get label() {
    return action.current.label;
  }, get asTable() {
    return action.current.asTable;
  }, toggleTable: () => action.current.toggleTable(), copy: () => action.current.copy(), save: () => action.current.save() }), [registerChart, menuKey]);
  useLayoutEffect(() => {
    refreshCharts?.();
  }, [refreshCharts, asTable, label]);
  const legend = isScatter ? scatter.groups.length > 0 ? <div className="dvui-chart-legend">{scatter.groups.map((group, index) => {
    const pressed = selectedList.some((item) => item === group.raw);
    return editable ? <button key={`${index}-${group.label}`} type="button" className="dvui-chart-key" aria-pressed={pressed} onClick={() => toggleCategory(group.raw)}><i style={{ background: group.color }} />{group.label}</button> : <span key={`${index}-${group.label}`} className="dvui-chart-key"><i style={{ background: group.color }} />{group.label}</span>;
  })}</div> : null : isDonut ? <div className="dvui-chart-legend dvui-chart-legend-list">{categories.map((name, at) => <div key={`${at}-${name}`} className="dvui-chart-key" data-dim={safeActive !== null && safeActive !== at ? "" : void 0} onPointerEnter={() => setActive(at)} onPointerLeave={() => setActive(null)}><i style={{ background: colorAt(at) }} /><span className="dvui-chart-key-name">{name}</span><span className="dvui-chart-key-value">{share(at)}</span></div>)}</div> : series.length > 1 ? <div className="dvui-chart-legend">{series.map((item, index) => <button key={`${index}-${item.name}`} type="button" className="dvui-chart-key" aria-pressed={shown[index]} onClick={() => setHidden((before) => {
    const clean = before.filter((i) => i < series.length);
    return clean.includes(index) ? clean.filter((i) => i !== index) : shown.filter(Boolean).length > 1 ? [...clean, index] : clean;
  })}><i style={{ background: item.color }} />{item.name || `${t("Series")} ${index + 1}`}</button>)}</div> : null;
  const askElement = (at) => ({
    label: isDonut ? categories[at] ?? "" : tipTitle,
    value: isDonut ? share(at) : tipRows.map((row) => `${row.name ? `${row.name} ` : ""}${row.value}`).join(" \xB7 ")
  });
  const plot = <div className="dvui-chart-plot" style={isDonut ? { width: svgWidth } : void 0} onPointerLeave={() => setActive(null)} onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setActive(null);
  }}>
    <svg ref={svgRef} className="dvui-chart-svg" width={svgWidth} height={drawn.height} viewBox={`0 0 ${svgWidth} ${drawn.height}`} role="img" aria-labelledby={labelId} tabIndex={0} onKeyDown={move} onDoubleClick={isScatter ? clearSelection : void 0}>
      {drawn.parts}
      {isDonut ? safeActive === null ? <text className="dvui-chart-center" x={svgWidth / 2} y={drawn.height / 2 + 5} textAnchor="middle">{unit === "%" ? "" : withUnit(drawn.total, unit)}</text> : <Fragment><text className="dvui-chart-center-name" x={svgWidth / 2} y={drawn.height / 2 - 4} textAnchor="middle">{fit(categories[safeActive] ?? "", drawn.size * 0.56, LABEL)}</text><text className="dvui-chart-center" x={svgWidth / 2} y={drawn.height / 2 + 14} textAnchor="middle">{share(safeActive)}</text></Fragment> : drawn.hits.map((hit, at) => <rect key={`h${at}`} className="dvui-chart-hit" x={hit.x} y={hit.y} width={hit.w} height={hit.h} onPointerEnter={() => setActive(at)} />)}
    </svg>
    {point && !asTable && (!isDonut || ask !== void 0) ? <div className="dvui-chart-tip-box" style={tipStyle}>
      {!isDonut ? <div className="dvui-chart-tip" role="status"><b>{tipTitle}</b>{tipRows.map((row, index) => <span key={index}><i style={{ background: row.color }} />{row.name ? `${row.name}  ` : ""}{row.value}</span>)}</div> : null}
      <AskButton ask={ask} element={askElement(safeActive)} t={t} className="dvui-chart-ask" />
    </div> : null}
  </div>;
  const scatterStatus = isScatter ? selectedList.length > 0 ? t("{n} selected: {values}", { n: selectedList.length, values: selectedList.map(asText).join(", ") }) : editable ? t("Click points to select; double-click to clear") : null : null;
  return <figure ref={box} className="dvui-chart" data-kind={kind}>
    <span id={labelId} hidden>{label}</span>
    {asTable ? <ChartTable data={data} t={t} ask={ask} /> : isDonut ? <div className={legendBeside ? "dvui-chart-donut dvui-chart-donut-beside" : "dvui-chart-donut"} onPointerLeave={() => setActive(null)}>{plot}{legend}</div> : <Fragment>{legend}{plot}</Fragment>}
    {asTable ? <div hidden>{plot}</div> : null}
    {scatterStatus ? <p className="dvui-chart-status" role="status">{scatterStatus}</p> : null}
    {copied ? <span className="dvui-chart-copied" role="status">{t("Copied")}</span> : null}
    {typeof node.caption === "string" && node.caption !== "" ? <figcaption className="dvui-caption">{node.caption}</figcaption> : null}
  </figure>;
}
export {
  ChartTable,
  PALETTE,
  PALETTE_FALLBACKS,
  WidgetChart,
  chartCsv,
  chartData,
  chartMarkdown,
  formatNumber,
  niceTicks,
  sparkline
};
