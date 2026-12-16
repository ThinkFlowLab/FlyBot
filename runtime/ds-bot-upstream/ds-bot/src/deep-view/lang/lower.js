import {
  ANSWER_TYPES,
  compileFormula,
  DSL_COMPONENTS,
  FORMULA_FUNCTIONS,
  INPUT_SET,
  MATH_CONSTANTS,
  REQUIRED_PROPS,
  SKELETON_SHAPES
} from "../core/index.js";
import { literalValue, walkAST } from "./ast.js";
import { printFormula } from "./formula-print.js";
const COMPONENTS = DSL_COMPONENTS;
const ITEMS = {
  Step: ["label", "status", "detail", "time"],
  Source: ["label", "url"],
  Col: ["key", "label", "format", "currency"],
  Series: ["name", "values", "type"],
  Node: ["label", "detail", "tone"],
  Edge: ["source", "target", "label"],
  Option: ["label", "value"]
};
const ID_ITEMS = /* @__PURE__ */ new Set(["Node"]);
const ID_TYPES = /* @__PURE__ */ new Set([...INPUT_SET, ...ANSWER_TYPES]);
function chartKindOf(parse, call) {
  const { positional, named } = splitArgs(parse, call.args);
  const entry = named.find(([key]) => key === "kind");
  const literal = literalOf(parse, entry === void 0 ? positional[0] : entry[1]);
  return typeof literal?.v === "string" ? literal.v.trim().toLowerCase() : void 0;
}
function isIdComponent(parse, call) {
  const type = COMPONENTS[call.name]?.type;
  if (type === void 0) return false;
  if (ID_TYPES.has(type)) return true;
  return type === "chart" && chartKindOf(parse, call) === "scatter";
}
const FORBIDDEN_KEYS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
const OK = (value) => ({ ok: true, value });
const SKIP = { ok: false };
function problem(ctx, line, message) {
  ctx.errors.push({ line, message });
}
function unresolvedRef(ctx, name, line) {
  ctx.unresolved.push(name);
  problem(ctx, line, `unknown name ${name}`);
  return { ok: false, placeholder: "block" };
}
function claim(ctx, id, line) {
  if (ctx.stack.includes(id)) {
    problem(ctx, line, `"${id}" refers to itself`);
    return false;
  }
  if (ctx.used.has(id)) {
    problem(ctx, line, `"${id}" is used more than once`);
    return false;
  }
  ctx.used.add(id);
  ctx.stack.push(id);
  return true;
}
function enter(ctx, id, line) {
  if (ctx.stack.includes(id)) {
    problem(ctx, line, `"${id}" refers to itself`);
    return false;
  }
  ctx.stack.push(id);
  return true;
}
function release(ctx, id) {
  const at = ctx.stack.lastIndexOf(id);
  if (at >= 0) ctx.stack.splice(at, 1);
}
function resolveTerminal(ctx, name, line) {
  let current = name;
  const seen = /* @__PURE__ */ new Set();
  for (; ; ) {
    const stmt = ctx.parse.statements.get(current);
    if (stmt === void 0) return void 0;
    if (stmt.expr.k !== "Ref") return { id: current, expr: stmt.expr, line: stmt.line };
    if (seen.has(current)) {
      problem(ctx, line, `"${name}" refers to itself`);
      return void 0;
    }
    seen.add(current);
    current = stmt.expr.n;
  }
}
function literalOf(parse, node, seen = /* @__PURE__ */ new Set()) {
  const direct = literalValue(node);
  if (direct !== void 0) return direct;
  if (node.k !== "Ref" || seen.has(node.n)) return void 0;
  seen.add(node.n);
  const stmt = parse.statements.get(node.n);
  return stmt === void 0 ? void 0 : literalOf(parse, stmt.expr, seen);
}
function objectOf(parse, node, seen = /* @__PURE__ */ new Set()) {
  if (node.k === "Obj") return node;
  if (node.k !== "Ref" || seen.has(node.n)) return void 0;
  seen.add(node.n);
  const stmt = parse.statements.get(node.n);
  return stmt === void 0 ? void 0 : objectOf(parse, stmt.expr, seen);
}
function arrayOf(parse, node, seen = /* @__PURE__ */ new Set()) {
  if (node.k === "Arr") return node;
  if (node.k !== "Ref" || seen.has(node.n)) return void 0;
  seen.add(node.n);
  const stmt = parse.statements.get(node.n);
  return stmt === void 0 ? void 0 : arrayOf(parse, stmt.expr, seen);
}
function classify(expr) {
  if (literalValue(expr) !== void 0) return "literal";
  if (expr.k === "Comp") return ITEMS[expr.name] === void 0 ? "component" : "item";
  if (expr.k === "Call" || expr.k === "BinOp" || expr.k === "UnaryOp" || expr.k === "Ternary") return "formula";
  return "collection";
}
function splitArgs(parse, args) {
  const last = args.at(-1);
  const object = last === void 0 ? void 0 : objectOf(parse, last);
  if (object !== void 0) return { positional: args.slice(0, -1), named: object.entries };
  return { positional: [...args], named: [] };
}
function explicitIdOf(parse, call) {
  const { named } = splitArgs(parse, call.args);
  const entry = named.find(([key]) => key === "id");
  const literal = entry === void 0 ? void 0 : literalOf(parse, entry[1]);
  return typeof literal?.v === "string" ? literal.v : void 0;
}
function mathPointIds(parse, call) {
  const { named } = splitArgs(parse, call.args);
  const entry = named.find(([key]) => key === "mathPoints");
  const points = entry === void 0 ? void 0 : arrayOf(parse, entry[1]);
  if (points === void 0) return [];
  const ids = [];
  for (const element of points.els) {
    const point = objectOf(parse, element);
    const id = point?.entries.find(([key]) => key === "id");
    const literal = id === void 0 ? void 0 : literalOf(parse, id[1]);
    if (typeof literal?.v === "string") ids.push(literal.v);
  }
  return ids;
}
function collectBindings(parse) {
  const names = /* @__PURE__ */ new Set();
  for (const stmt of parse.statements.values()) {
    walkAST(stmt.expr, (node) => {
      if (node.k !== "Comp") return;
      const signature = COMPONENTS[node.name];
      if (signature === void 0) return;
      const explicit = explicitIdOf(parse, node);
      if (isIdComponent(parse, node)) {
        if (explicit !== void 0) names.add(explicit);
        if (node === stmt.expr) names.add(stmt.id);
      }
      if (signature.type === "math") {
        for (const point of mathPointIds(parse, node)) {
          names.add(`${point}X`);
          names.add(`${point}Y`);
        }
      }
    });
  }
  return names;
}
function mapAst(node, fn) {
  const mapped = fn(node);
  switch (mapped.k) {
    case "BinOp":
      return { ...mapped, left: mapAst(mapped.left, fn), right: mapAst(mapped.right, fn) };
    case "UnaryOp":
      return { ...mapped, operand: mapAst(mapped.operand, fn) };
    case "Ternary":
      return { ...mapped, cond: mapAst(mapped.cond, fn), then: mapAst(mapped.then, fn), else: mapAst(mapped.else, fn) };
    case "Comp":
    case "Call":
      return { ...mapped, args: mapped.args.map((arg) => mapAst(arg, fn)) };
    case "Arr":
      return { ...mapped, els: mapped.els.map((element) => mapAst(element, fn)) };
    case "Obj":
      return { ...mapped, entries: mapped.entries.map(([key, value]) => [key, mapAst(value, fn)]) };
    default:
      return mapped;
  }
}
function substituteRef(ctx, node, line) {
  if (node.k !== "Ref") return node;
  const terminal = resolveTerminal(ctx, node.n, line);
  if (terminal === void 0) return node;
  switch (classify(terminal.expr)) {
    case "literal":
      return terminal.expr;
    case "formula":
      return { k: "Ref", n: terminal.id };
    case "component": {
      const call = terminal.expr;
      if (isIdComponent(ctx.parse, call)) return { k: "Ref", n: explicitIdOf(ctx.parse, call) ?? terminal.id };
      return { k: "Ref", n: terminal.id };
    }
    default:
      return { k: "Ref", n: terminal.id };
  }
}
function formulaText(ctx, expr, line) {
  const substituted = mapAst(expr, (node) => substituteRef(ctx, node, line));
  const names = /* @__PURE__ */ new Set();
  let bad;
  walkAST(substituted, (node) => {
    if (node.k === "Ref") names.add(node.n);
    else if (node.k === "Call" && !FORMULA_FUNCTIONS.includes(node.name)) bad ??= `unknown function "${node.name}"`;
  });
  if (bad !== void 0) {
    problem(ctx, line, bad);
    return void 0;
  }
  for (const name of names) {
    if (ctx.bindings.has(name)) continue;
    const stmt = ctx.parse.statements.get(name);
    if (stmt !== void 0 && stmt.expr.k !== "Ref" && classify(stmt.expr) === "formula") {
      ctx.referenced.add(name);
      continue;
    }
    if (MATH_CONSTANTS.has(name)) continue;
    if (stmt !== void 0) {
      problem(ctx, line, `"${name}" is not a value a formula can read`);
      return void 0;
    }
    unresolvedRef(ctx, name, line);
    return void 0;
  }
  const text = printFormula(substituted);
  if (text === void 0) {
    problem(ctx, line, "this expression cannot be a formula");
    return void 0;
  }
  return text;
}
function notScalar(ctx, line) {
  problem(ctx, line, "expected a literal value here");
  return SKIP;
}
function checkLiteralKeys(ctx, node, line) {
  let ok = true;
  walkAST(node, (current) => {
    if (current.k !== "Obj") return;
    for (const [key] of current.entries) {
      if (!FORBIDDEN_KEYS.has(key)) continue;
      problem(ctx, line, `"${key}" cannot be a property name`);
      ok = false;
    }
  });
  return ok;
}
function setProp(ctx, target, key, value, line) {
  if (FORBIDDEN_KEYS.has(key)) {
    problem(ctx, line, `"${key}" cannot be a property name`);
    return;
  }
  target[key] = value;
}
function lowerValue(ctx, expr, line, scalarOnly = false, itemIds = false) {
  const literal = literalValue(expr);
  if (literal !== void 0) return checkLiteralKeys(ctx, expr, line) ? OK(literal.v) : SKIP;
  switch (expr.k) {
    case "Ref": {
      const terminal = resolveTerminal(ctx, expr.n, line);
      if (terminal === void 0) {
        if (ctx.bindings.has(expr.n) || MATH_CONSTANTS.has(expr.n)) {
          return scalarOnly ? notScalar(ctx, line) : OK({ "=": expr.n });
        }
        return unresolvedRef(ctx, expr.n, line);
      }
      switch (classify(terminal.expr)) {
        case "literal":
          return checkLiteralKeys(ctx, terminal.expr, line) ? OK(literalValue(terminal.expr).v) : SKIP;
        case "formula":
          ctx.referenced.add(terminal.id);
          return scalarOnly ? notScalar(ctx, line) : OK({ "=": terminal.id });
        case "component": {
          const call = terminal.expr;
          const type = COMPONENTS[call.name]?.type;
          if (isIdComponent(ctx.parse, call)) {
            return scalarOnly ? notScalar(ctx, line) : OK({ "=": explicitIdOf(ctx.parse, call) ?? terminal.id });
          }
          if (type === "badge") {
            if (scalarOnly) return notScalar(ctx, line);
            if (!claim(ctx, terminal.id, line)) return SKIP;
            const lowered = lowerComponent(ctx, call, terminal.line, terminal.id, []);
            release(ctx, terminal.id);
            return lowered;
          }
          problem(ctx, line, `"${expr.n}" is a component; it cannot be used as a value`);
          return SKIP;
        }
        case "item":
          if (itemIds) return lowerNodeId(ctx, expr, line);
          problem(ctx, line, `"${expr.n}" is an item; it belongs in a list`);
          return SKIP;
        default: {
          if (!enter(ctx, terminal.id, line)) return SKIP;
          const lowered = lowerValue(ctx, terminal.expr, terminal.line, scalarOnly, itemIds);
          release(ctx, terminal.id);
          return lowered;
        }
      }
    }
    case "Arr": {
      const out = [];
      for (const element of expr.els) {
        const lowered = lowerValue(ctx, element, line, scalarOnly, itemIds);
        if (lowered.ok) out.push(lowered.value);
      }
      return OK(out);
    }
    case "Obj": {
      const out = {};
      for (const [key, value] of expr.entries) {
        const lowered = lowerValue(ctx, value, line, scalarOnly, itemIds);
        if (lowered.ok) setProp(ctx, out, key, lowered.value, line);
      }
      return OK(out);
    }
    case "Comp":
      if (COMPONENTS[expr.name]?.type === "badge") {
        if (scalarOnly) return notScalar(ctx, line);
        return lowerComponent(ctx, expr, line, void 0, []);
      }
      problem(ctx, line, "a component cannot be used as a value");
      return SKIP;
    case "Call":
    case "BinOp":
    case "UnaryOp":
    case "Ternary": {
      if (scalarOnly) return notScalar(ctx, line);
      const text = formulaText(ctx, expr, line);
      return text === void 0 ? SKIP : OK({ "=": text });
    }
    default:
      problem(ctx, line, "expected a value");
      return SKIP;
  }
}
function arraySource(ctx, expr, line) {
  if (expr.k === "Arr") return { ok: true, els: expr.els };
  if (expr.k === "Ref") {
    const terminal = resolveTerminal(ctx, expr.n, line);
    if (terminal === void 0) return unresolvedRef(ctx, expr.n, line);
    const kind = classify(terminal.expr);
    if (kind === "component" || kind === "item") return { ok: true, els: [expr] };
    if (kind !== "literal" && kind !== "collection") {
      problem(ctx, line, `"${expr.n}" is not a list`);
      return { ok: false };
    }
    const entered = kind === "collection";
    if (entered && !enter(ctx, terminal.id, line)) return { ok: false };
    const inner = arraySource(ctx, terminal.expr, terminal.line);
    if (entered) release(ctx, terminal.id);
    return inner;
  }
  return { ok: true, els: [expr] };
}
function lowerNode(ctx, expr, line, self, path) {
  if (expr.k === "Comp") return lowerComponent(ctx, expr, line, self, path);
  if (expr.k === "Ref") {
    const terminal = resolveTerminal(ctx, expr.n, line);
    if (terminal === void 0) return unresolvedRef(ctx, expr.n, line);
    if (classify(terminal.expr) !== "component") {
      problem(ctx, line, `"${expr.n}" is not a component`);
      return SKIP;
    }
    if (!claim(ctx, terminal.id, line)) return SKIP;
    const lowered = lowerComponent(ctx, terminal.expr, terminal.line, terminal.id, path);
    release(ctx, terminal.id);
    return lowered;
  }
  problem(ctx, line, "expected a component");
  return SKIP;
}
function lowerComponent(ctx, call, line, self, path) {
  const signature = COMPONENTS[call.name];
  if (signature === void 0) {
    problem(ctx, line, ITEMS[call.name] === void 0 ? `unknown component ${call.name}` : `${call.name}() is an item, not a component`);
    return SKIP;
  }
  const { positional, named } = splitArgs(ctx.parse, call.args);
  if (positional.length > signature.params.length) {
    const most = signature.params.length;
    problem(ctx, line, `${call.name}() takes at most ${most} argument${most === 1 ? "" : "s"}; got ${positional.length}`);
    return SKIP;
  }
  const mark = ctx.skeletons.length;
  const node = { type: signature.type };
  let pending;
  const read = (key, arg) => {
    const before = ctx.unresolved.length;
    const lowered = lowerProp(ctx, signature.type, key, arg, line, path);
    const kind = signature.type === "chart" ? chartKindOf(ctx.parse, call) : void 0;
    const ownList = kind === "scatter" && (key === "data" || key === "xKey" || key === "yKey");
    const required = REQUIRED_PROPS[signature.type]?.includes(key) === true || ownList;
    if (ctx.placeholders && ctx.unresolved.length > before && required && (!lowered.ok || key !== "children")) {
      pending ??= SKELETON_SHAPES[signature.type] ?? "block";
      return;
    }
    if (lowered.ok) setProp(ctx, node, key, lowered.value, line);
  };
  positional.forEach((arg, index) => read(signature.params[index], arg));
  for (const [key, arg] of named) read(key, arg);
  if (pending !== void 0) {
    ctx.skeletons.length = mark;
    return { ok: false, placeholder: pending };
  }
  if (self !== void 0 && isIdComponent(ctx.parse, call) && node.id === void 0) node.id = self;
  return OK(node);
}
function lowerProp(ctx, type, key, expr, line, path) {
  switch (key) {
    case "children":
      return lowerChildren(ctx, expr, line, path, type === "tabs" ? 2 : 1);
    case "rows":
      return lowerRows(ctx, expr, line);
    case "items":
      return lowerItems(ctx, type === "sources" ? "Source" : "Step", expr, line);
    case "nodes":
      return lowerItems(ctx, "Node", expr, line);
    case "groups":
      return type === "flow" ? lowerValue(ctx, expr, line, false, true) : lowerValue(ctx, expr, line);
    case "edges":
      return lowerItems(ctx, "Edge", expr, line);
    case "options":
      return lowerItems(ctx, "Option", expr, line, type === "options" ? "description" : "value");
    case "curves": {
      const lowered = lowerValue(ctx, expr, line);
      if (lowered.ok && type === "math") recordCurveRefs(ctx, lowered.value);
      return lowered;
    }
    case "columns":
      return lowerItems(ctx, "Col", expr, line);
    case "series":
      return lowerItems(ctx, "Series", expr, line);
    case "categories":
      return lowerScalars(ctx, expr, line);
    case "let":
      return lowerLetProp(ctx, expr, line);
    case "id":
      return lowerId(ctx, expr, line);
    default:
      return lowerValue(ctx, expr, line);
  }
}
function lowerChildren(ctx, expr, line, path, minChildren = 1) {
  const source = arraySource(ctx, expr, line);
  if (!source.ok) return SKIP;
  const mark = ctx.skeletons.length;
  const children = [];
  pushChildren(ctx, source.els, line, path, children, { at: 0 });
  if (ctx.skeletons.length > mark && children.length < minChildren) {
    ctx.skeletons.length = mark;
    return { ok: false, placeholder: "block" };
  }
  return OK(children);
}
function pushChildren(ctx, els, line, path, out, drawn) {
  for (const element of els) {
    if (element.k === "Arr") {
      pushChildren(ctx, element.els, line, path, out, drawn);
      continue;
    }
    const lowered = lowerNode(ctx, element, line, void 0, [...path, out.length]);
    if (lowered.ok) {
      out.push(lowered.value);
      drawn.at += 1;
    } else if (ctx.placeholders && lowered.placeholder !== void 0) {
      ctx.skeletons.push({ path, index: drawn.at, shape: lowered.placeholder });
      drawn.at += 1;
    }
  }
}
function lowerItems(ctx, itemName, expr, line, valueKey) {
  const source = arraySource(ctx, expr, line);
  if (!source.ok) return SKIP;
  const items = [];
  source.els.forEach((element, index) => {
    const lowered = lowerItemElement(ctx, itemName, element, line, index, valueKey);
    if (lowered.ok) items.push(lowered.value);
  });
  return OK(items);
}
function lowerItemElement(ctx, itemName, element, line, index, valueKey) {
  if (element.k === "Comp") {
    if (element.name !== itemName) {
      problem(ctx, line, `expected ${itemName}() here`);
      return SKIP;
    }
    return lowerItem(ctx, itemName, element, line, void 0, valueKey);
  }
  if (element.k === "Obj") {
    const out = {};
    for (const [key, value] of element.entries) {
      const lowered2 = key === "id" ? lowerId(ctx, value, line) : lowerValue(ctx, value, line);
      if (lowered2.ok) setProp(ctx, out, key, lowered2.value, line);
    }
    return OK(out);
  }
  if (element.k === "Str" && itemName === "Col") return OK({ key: `c${index}`, label: element.v });
  if (element.k === "Str" && itemName === "Option") return OK(element.v);
  if (element.k === "Ref") {
    const terminal = resolveTerminal(ctx, element.n, line);
    if (terminal === void 0) return unresolvedRef(ctx, element.n, line);
    const kind = classify(terminal.expr);
    if (kind === "literal") return checkLiteralKeys(ctx, terminal.expr, line) ? OK(literalValue(terminal.expr).v) : SKIP;
    if (kind === "item") {
      const call = terminal.expr;
      if (call.name !== itemName) {
        problem(ctx, line, `expected ${itemName}() here`);
        return SKIP;
      }
      const once = ID_ITEMS.has(itemName);
      if (!(once ? claim(ctx, terminal.id, line) : enter(ctx, terminal.id, line))) return SKIP;
      const lowered2 = lowerItem(ctx, itemName, call, terminal.line, terminal.id, valueKey);
      release(ctx, terminal.id);
      return lowered2;
    }
    problem(ctx, line, `expected ${itemName}() where "${element.n}" is used`);
    return SKIP;
  }
  const lowered = lowerValue(ctx, element, line);
  return lowered;
}
function lowerItem(ctx, itemName, call, line, self, valueKey) {
  const params = ITEMS[itemName];
  const { positional, named } = splitArgs(ctx.parse, call.args);
  if (positional.length > params.length) {
    const most = params.length;
    problem(ctx, line, `${itemName}() takes at most ${most} argument${most === 1 ? "" : "s"}; got ${positional.length}`);
    return SKIP;
  }
  const item = {};
  const read = (key, arg) => {
    if (key === "source" || key === "target") return lowerNodeId(ctx, arg, line);
    if (key === "id") return lowerId(ctx, arg, line);
    return lowerValue(ctx, arg, line);
  };
  positional.forEach((arg, index) => {
    const key = params[index];
    const mapped = key === "value" && valueKey !== void 0 ? valueKey : key;
    const lowered = read(key, arg);
    if (lowered.ok) setProp(ctx, item, mapped, lowered.value, line);
  });
  for (const [key, arg] of named) {
    const mapped = key === "value" && valueKey !== void 0 ? valueKey : key;
    const lowered = read(key, arg);
    if (lowered.ok) setProp(ctx, item, mapped, lowered.value, line);
  }
  if (item.id === void 0 && self !== void 0 && ID_ITEMS.has(itemName)) item.id = self;
  if (ID_ITEMS.has(itemName) && item.id === void 0) {
    problem(ctx, line, itemName + '() needs an id: name the statement or pass { id: "..." }');
    return SKIP;
  }
  return OK(item);
}
function lowerNodeId(ctx, expr, line) {
  if (expr.k === "Str") return OK(expr.v);
  if (expr.k === "Ref") {
    const terminal = resolveTerminal(ctx, expr.n, line);
    if (terminal === void 0) return unresolvedRef(ctx, expr.n, line);
    const kind = classify(terminal.expr);
    if (kind === "literal") {
      const value = literalValue(terminal.expr).v;
      if (typeof value === "string") return OK(value);
      problem(ctx, line, `"${expr.n}" is not a node name`);
      return SKIP;
    }
    if (kind === "item" || kind === "component") {
      return OK(explicitIdOf(ctx.parse, terminal.expr) ?? terminal.id);
    }
    problem(ctx, line, `"${expr.n}" is not a node name`);
    return SKIP;
  }
  problem(ctx, line, "expected a node name");
  return SKIP;
}
function lowerRows(ctx, expr, line) {
  const source = arraySource(ctx, expr, line);
  if (!source.ok) return SKIP;
  const rows = [];
  for (const row of source.els) {
    if (row.k === "Arr") {
      rows.push(cellsOf(ctx, row.els, line));
      continue;
    }
    if (row.k === "Ref") {
      const terminal = resolveTerminal(ctx, row.n, line);
      if (terminal === void 0) {
        unresolvedRef(ctx, row.n, line);
        continue;
      }
      const kind = classify(terminal.expr);
      if (kind === "literal") {
        if (!checkLiteralKeys(ctx, terminal.expr, line)) continue;
        const value = literalValue(terminal.expr).v;
        if (Array.isArray(value)) rows.push(value);
        else problem(ctx, line, `"${row.n}" is not a row`);
        continue;
      }
      if (kind === "collection" && terminal.expr.k === "Arr") {
        if (!enter(ctx, terminal.id, line)) continue;
        rows.push(cellsOf(ctx, terminal.expr.els, terminal.line));
        release(ctx, terminal.id);
        continue;
      }
    }
    problem(ctx, line, "expected a row of cells");
  }
  return OK(rows);
}
function cellsOf(ctx, cells, line) {
  const out = [];
  for (const cell of cells) {
    const lowered = lowerValue(ctx, cell, line);
    if (lowered.ok) out.push(lowered.value);
  }
  return out;
}
function lowerScalars(ctx, expr, line) {
  const source = arraySource(ctx, expr, line);
  if (!source.ok) return SKIP;
  const out = [];
  for (const element of source.els) {
    const lowered = lowerValue(ctx, element, line, true);
    if (lowered.ok) out.push(lowered.value);
  }
  return OK(out);
}
function recordFormulaStringRefs(ctx, source) {
  if (typeof source !== "string" || source.trim() === "") return;
  const compiled = compileFormula(source);
  if ("names" in compiled && Array.isArray(compiled.names)) {
    for (const name of compiled.names) {
      if (ctx.parse.statements.has(name)) ctx.referenced.add(name);
    }
  }
}
function recordCurveRefs(ctx, curves) {
  const list = Array.isArray(curves) ? curves : [curves];
  for (const item of list) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const curve = item;
    recordFormulaStringRefs(ctx, curve.expression);
    if (curve.parametric !== null && typeof curve.parametric === "object" && !Array.isArray(curve.parametric)) {
      const parametric = curve.parametric;
      recordFormulaStringRefs(ctx, parametric.x);
      recordFormulaStringRefs(ctx, parametric.y);
    }
  }
}
function lowerLetProp(ctx, expr, line) {
  if (expr.k !== "Obj") {
    problem(ctx, line, "let expects an object of names to formulas");
    return SKIP;
  }
  const out = {};
  for (const [name, value] of expr.entries) {
    const literal = literalValue(value);
    if (typeof literal?.v === "string") {
      if (FORBIDDEN_KEYS.has(name)) problem(ctx, line, `"${name}" cannot be a let name`);
      else {
        out[name] = literal.v;
        recordFormulaStringRefs(ctx, literal.v);
      }
      continue;
    }
    const text = formulaText(ctx, value, line);
    if (text !== void 0) {
      if (FORBIDDEN_KEYS.has(name)) problem(ctx, line, `"${name}" cannot be a let name`);
      else out[name] = text;
    }
  }
  return OK(out);
}
function lowerId(ctx, expr, line) {
  const literal = literalOf(ctx.parse, expr);
  if (typeof literal?.v === "string") return OK(literal.v);
  problem(ctx, line, "id must be a string");
  return SKIP;
}
function readTitle(ctx) {
  const stmt = ctx.parse.statements.get("title");
  if (stmt === void 0) return void 0;
  const terminal = stmt.expr.k === "Ref" ? resolveTerminal(ctx, stmt.expr.n, stmt.line) : { id: "title", expr: stmt.expr, line: stmt.line };
  const literal = terminal === void 0 ? void 0 : literalValue(terminal.expr);
  if (typeof literal?.v === "string") return literal.v;
  problem(ctx, stmt.line, "title must be a string");
  return void 0;
}
function collectLets(ctx) {
  const lets = /* @__PURE__ */ new Map();
  const seen = /* @__PURE__ */ new Set();
  const queue = [...ctx.referenced];
  while (queue.length > 0) {
    const name = queue.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    const stmt = ctx.parse.statements.get(name);
    if (stmt === void 0 || stmt.expr.k === "Ref") continue;
    if (classify(stmt.expr) !== "formula") continue;
    const text = formulaText(ctx, stmt.expr, stmt.line);
    if (text !== void 0) lets.set(name, text);
    for (const next of ctx.referenced) if (!seen.has(next)) queue.push(next);
  }
  return lets;
}
function withLets(view, lets, skeletons) {
  if (lets.size === 0) return view;
  const entries = Object.fromEntries(lets);
  const node = view;
  if (node.type === "stack" || node.type === "row") {
    const existing = typeof node.let === "object" && node.let !== null && !Array.isArray(node.let) ? node.let : {};
    node.let = { ...existing, ...entries };
    return node;
  }
  for (let i = 0; i < skeletons.length; i += 1) {
    skeletons[i] = { ...skeletons[i], path: [0, ...skeletons[i].path] };
  }
  return { type: "stack", let: entries, children: [view] };
}
function lowerDeepUiLang(parse, placeholders = false) {
  const ctx = {
    parse,
    errors: [],
    unresolved: [],
    used: /* @__PURE__ */ new Set(),
    stack: [],
    referenced: /* @__PURE__ */ new Set(),
    bindings: collectBindings(parse),
    skeletons: [],
    placeholders
  };
  const title = readTitle(ctx);
  let view;
  const root = parse.statements.get("root");
  if (root !== void 0 && claim(ctx, "root", root.line)) {
    const lowered = lowerNode(ctx, root.expr, root.line, "root", []);
    release(ctx, "root");
    if (lowered.ok) view = lowered.value;
  }
  if (view !== void 0) view = withLets(view, collectLets(ctx), ctx.skeletons);
  return {
    view,
    title,
    errors: ctx.errors,
    unresolved: [...new Set(ctx.unresolved)],
    dropped: parse.dropped,
    incomplete: parse.incomplete,
    skeletons: ctx.skeletons
  };
}
export {
  lowerDeepUiLang
};
