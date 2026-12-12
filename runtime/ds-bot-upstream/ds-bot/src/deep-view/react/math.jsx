import React, { useEffect, useRef } from "react";
import { Coordinates, Mafs, Plot, Point, Polygon, Text, Vector, useMovablePoint } from "mafs";
import { compileFormula, evaluate, isName } from "../core/index.js";
import { isRecord } from "../contracts.js";
import { english } from "./ui.jsx";
const DEFAULT_DOMAIN = [-10, 10];
const DEFAULT_RANGE = [-10, 10];
const CURVE_COLORS = [
  "var(--dvui-chart-1)",
  "var(--dvui-chart-2)",
  "var(--dvui-chart-3)",
  "var(--dvui-chart-4)"
];
const curveColor = (index) => CURVE_COLORS[index % CURVE_COLORS.length];
const POINT_COLOR = "var(--dvui-chart-1)";
const MIN_SAMPLING_DEPTH = 5;
const MAX_SAMPLING_DEPTH = 10;
import { mathStyles } from "./math-styles.js";
const safeLookup = (lookup) => (name) => {
  try {
    return lookup(name);
  } catch {
    return void 0;
  }
};
const finite = (value) => typeof value === "number" && Number.isFinite(value) ? value : void 0;
function mathBounds(domain, range) {
  const read = (value, fallback) => {
    if (!Array.isArray(value)) return fallback;
    const a = finite(value[0]);
    const b = finite(value[1]);
    if (a === void 0 || b === void 0 || a === b) return fallback;
    return a < b ? [a, b] : [b, a];
  };
  return { x: read(domain, DEFAULT_DOMAIN), y: read(range, DEFAULT_RANGE) };
}
const DEFAULT_PARAMETER = [0, 2 * Math.PI];
function compileCurves(curves) {
  if (!Array.isArray(curves)) return [];
  const out = [];
  for (const item of curves) {
    const label = typeof item?.label === "string" ? item.label : void 0;
    const parametric = item?.parametric;
    if (parametric !== void 0 && parametric !== null && typeof parametric === "object") {
      const x = compileFormula(typeof parametric.x === "string" ? parametric.x : "");
      const y = compileFormula(typeof parametric.y === "string" ? parametric.y : "");
      const from = finite(parametric.t?.[0]);
      const to = finite(parametric.t?.[1]);
      const t = from !== void 0 && to !== void 0 && from !== to ? [from, to] : DEFAULT_PARAMETER;
      out.push(x.error !== void 0 || y.error !== void 0 ? { label, expression: "", error: x.error ?? y.error } : { label, expression: "", parametric: { x: x.tree, y: y.tree, t } });
      continue;
    }
    const expression = typeof item?.expression === "string" ? item.expression : "";
    const compiled = compileFormula(expression);
    out.push(compiled.error === void 0 ? { label, expression, tree: compiled.tree } : { label, expression, error: compiled.error });
  }
  return out;
}
function curveAt(curve, x, lookup) {
  if (curve.tree === void 0) return NaN;
  const scope = (name) => {
    if (name === "x") return x;
    try {
      return lookup(name);
    } catch {
      return void 0;
    }
  };
  const result = evaluate(curve.tree, scope);
  const value = result.error === void 0 ? finite(result.value) : void 0;
  return value === void 0 ? NaN : value;
}
function parametricAt(curve, t, lookup) {
  const parametric = curve.parametric;
  if (parametric === void 0) return [NaN, NaN];
  const scope = (name) => {
    if (name === "t") return t;
    try {
      return lookup(name);
    } catch {
      return void 0;
    }
  };
  const x = evaluate(parametric.x, scope);
  const y = evaluate(parametric.y, scope);
  const fx = x.error === void 0 ? finite(x.value) : void 0;
  const fy = y.error === void 0 ? finite(y.value) : void 0;
  return [fx ?? NaN, fy ?? NaN];
}
function sampleParametric(curve, lookup, samples = 64) {
  const parametric = curve.parametric;
  if (parametric === void 0) return [];
  const count = Math.max(2, Math.min(512, Math.floor(samples)));
  const [min, max] = parametric.t;
  const out = [];
  for (let index = 0; index < count; index += 1) {
    const t = min + (max - min) * index / (count - 1);
    const point = parametricAt(curve, t, lookup);
    if (Number.isFinite(point[0]) && Number.isFinite(point[1])) out.push(point);
  }
  return out;
}
function mathVectors(node) {
  return (Array.isArray(node.vectors) ? node.vectors : []).filter((item) => isRecord(item) && Array.isArray(item.from) && Array.isArray(item.to) && finite(item.from[0]) !== void 0 && finite(item.from[1]) !== void 0 && finite(item.to[0]) !== void 0 && finite(item.to[1]) !== void 0);
}
function mathIntervals(node) {
  return (Array.isArray(node.intervals) ? node.intervals : []).filter((item) => isRecord(item) && finite(item.from) !== void 0 && finite(item.to) !== void 0);
}
function sampleCurve(curve, domain, lookup, samples = 64) {
  const count = Math.max(2, Math.min(512, Math.floor(samples)));
  const [min, max] = domain;
  const out = [];
  for (let index = 0; index < count; index += 1) {
    const x = min + (max - min) * index / (count - 1);
    const y = curveAt(curve, x, lookup);
    if (Number.isFinite(y)) out.push([x, y]);
  }
  return out;
}
function pointBinding(id) {
  return { x: `${id}X`, y: `${id}Y` };
}
function readPoint(point, lookup) {
  const binding = pointBinding(point.id);
  return [finite(lookup(binding.x)) ?? point.x, finite(lookup(binding.y)) ?? point.y];
}
function mathPointValues(points) {
  const values = {};
  for (const point of points) values[pointBinding(point.id).x] = point.x;
  for (const point of points) values[pointBinding(point.id).y] = point.y;
  return values;
}
function curveLabelAt(curve, domain, lookup) {
  if (typeof curve.label !== "string" || curve.label === "") return null;
  const samples = sampleCurve(curve, domain, lookup, 40);
  const last = samples.at(-1);
  if (last === void 0) return null;
  return { at: last, text: curve.label };
}
function useBoundPoint(point, lookup, setInput) {
  const [declaredX, declaredY] = [finite(point.x) ?? 0, finite(point.y) ?? 0];
  const externalX = finite(lookup(pointBinding(point.id).x)) ?? declaredX;
  const externalY = finite(lookup(pointBinding(point.id).y)) ?? declaredY;
  const movable = useMovablePoint([externalX, externalY], {
    color: POINT_COLOR,
    ...point.constrain === "horizontal" || point.constrain === "vertical" ? { constrain: point.constrain } : {}
  });
  const { x, y, setPoint } = movable;
  const localRef = useRef([x, y]);
  localRef.current = [x, y];
  useEffect(() => {
    setInput(pointBinding(point.id).x, x);
    setInput(pointBinding(point.id).y, y);
  }, [setInput, point.id, x, y]);
  useEffect(() => {
    if (Math.abs(externalX - localRef.current[0]) > 1e-9 || Math.abs(externalY - localRef.current[1]) > 1e-9) {
      setPoint([externalX, externalY]);
    }
  }, [externalX, externalY, setPoint]);
  return { spec: point, x, y, element: movable.element };
}
function EditableMathPoint({ point, lookup, setInput }) {
  return useBoundPoint(point, lookup, setInput).element;
}
function MathView({ node, lookup, setInput, t = english, editable = true }) {
  const safe = safeLookup(lookup);
  const bounds = mathBounds(node.domain, node.range);
  const curves = compileCurves(node.curves);
  const declared = (Array.isArray(node.mathPoints) ? node.mathPoints : []).filter((point) => isRecord(point) && isName(point.id));
  const points = declared.map((spec) => ({
    spec,
    x: finite(safe(pointBinding(spec.id).x)) ?? finite(spec.x) ?? 0,
    y: finite(safe(pointBinding(spec.id).y)) ?? finite(spec.y) ?? 0
  }));
  const shown = curves.filter((curve) => curve.tree !== void 0 || curve.parametric !== void 0);
  const vectors = mathVectors(node);
  const intervals = mathIntervals(node);
  const readouts = points.filter((item) => typeof item.spec.label === "string" && item.spec.label !== "");
  return <figure className="dvui-math">
    <div className="dvui-math-plot">
      <Mafs height={320} pan={node.panZoom === true} zoom={node.panZoom === true} viewBox={{ x: bounds.x, y: bounds.y, padding: 0 }}>
        <Coordinates.Cartesian />
        {intervals.map((interval, index) => <g key={`interval-${index}`}>
          <Polygon points={[[interval.from, bounds.y[0]], [interval.to, bounds.y[0]], [interval.to, bounds.y[1]], [interval.from, bounds.y[1]]]} color={curveColor(index)} fillOpacity={0.16} />
          {typeof interval.label === "string" && interval.label !== "" ? <Text x={(interval.from + interval.to) / 2} y={bounds.y[1]} attach="s" attachDistance={8} color={curveColor(index)}>{interval.label}</Text> : null}
        </g>)}
        {shown.map((curve, index) => {
    const color = curveColor(index);
    if (curve.parametric !== void 0) {
      const last = sampleParametric(curve, safe, 40).at(-1);
      const label2 = typeof curve.label === "string" && curve.label !== "" && last !== void 0 ? { at: last, text: curve.label } : null;
      return <g key={`parametric-${index}`}>
              <Plot.Parametric xy={(t2) => parametricAt(curve, t2, safe)} t={curve.parametric.t} color={color} minSamplingDepth={MIN_SAMPLING_DEPTH} maxSamplingDepth={MAX_SAMPLING_DEPTH} />
              {label2 ? <Text x={label2.at[0]} y={label2.at[1]} attach="ne" attachDistance={8} color={color}>{label2.text}</Text> : null}
            </g>;
    }
    const label = curveLabelAt(curve, bounds.x, safe);
    return <g key={`${curve.expression}-${index}`}>
            <Plot.OfX y={(x) => curveAt(curve, x, safe)} domain={bounds.x} color={color} minSamplingDepth={MIN_SAMPLING_DEPTH} maxSamplingDepth={MAX_SAMPLING_DEPTH} />
            {label ? <Text x={label.at[0]} y={label.at[1]} attach="ne" attachDistance={8} color={color}>{label.text}</Text> : null}
          </g>;
  })}
        {vectors.map((vector, index) => <g key={`vector-${index}`}>
          <Vector tail={vector.from} tip={vector.to} color={curveColor(index)} />
          {typeof vector.label === "string" && vector.label !== "" ? <Text x={(vector.from[0] + vector.to[0]) / 2} y={(vector.from[1] + vector.to[1]) / 2} attach="ne" attachDistance={8} color={curveColor(index)}>{vector.label}</Text> : null}
        </g>)}
        {points.map((item) => editable ? <EditableMathPoint key={item.spec.id} point={item.spec} lookup={safe} setInput={setInput} /> : <Point key={item.spec.id} x={item.x} y={item.y} color={POINT_COLOR} />)}
      </Mafs>
    </div>
    {readouts.length > 0 ? <div className="dvui-math-readout" aria-label={t("Point values")}>
      {readouts.map((item) => <span key={item.spec.id}><i style={{ background: POINT_COLOR }} />{item.spec.label} ({formatCoordinate(item.x)}, {formatCoordinate(item.y)})</span>)}
    </div> : null}
    {typeof node.caption === "string" && node.caption !== "" ? <figcaption className="dvui-caption">{node.caption}</figcaption> : null}
  </figure>;
}
function formatCoordinate(value) {
  return Number.isFinite(value) ? String(Number(value.toPrecision(6))) : "\u2014";
}
export {
  CURVE_COLORS,
  DEFAULT_DOMAIN,
  DEFAULT_PARAMETER,
  DEFAULT_RANGE,
  MAX_SAMPLING_DEPTH,
  MIN_SAMPLING_DEPTH,
  MathView,
  compileCurves,
  curveAt,
  curveColor,
  mathBounds,
  mathIntervals,
  mathPointValues,
  mathStyles,
  mathVectors,
  parametricAt,
  pointBinding,
  readPoint,
  sampleCurve,
  sampleParametric
};
