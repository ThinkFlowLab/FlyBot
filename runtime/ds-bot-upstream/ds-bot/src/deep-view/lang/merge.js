import { compileFormula } from "../core/index.js";
import { walkAST } from "./ast.js";
import { parseExpressionChecked } from "./expressions.js";
import { tokenize } from "./lexer.js";
import { autoClose, split } from "./statements.js";
const TITLE_ID = "title";
function parseStatements(input, skipped = []) {
  return split(tokenize(input), skipped).map((stmt) => {
    const raw = input.slice(stmt.start ?? 0, stmt.end ?? input.length).trimEnd();
    const incomplete = autoClose(raw).wasIncomplete;
    const parsed = parseExpressionChecked(stmt.tokens);
    const problem = incomplete ? "unclosed string or bracket" : parsed.problem;
    return {
      id: stmt.id,
      ast: parsed.node,
      deletes: problem === void 0 && parsed.node.k === "Null",
      ...problem !== void 0 ? { problem } : {},
      start: stmt.start,
      raw
    };
  });
}
function collectRefs(node, out) {
  const addFormula = (source) => {
    const compiled = compileFormula(source);
    if ("names" in compiled && Array.isArray(compiled.names)) {
      for (const name of compiled.names) out.add(name);
    }
  };
  walkAST(node, (current) => {
    if (current.k === "Ref") out.add(current.n);
    else if (current.k === "Obj") {
      for (const [key, value] of current.entries) {
        if ((key === "expression" || key === "x" || key === "y") && value.k === "Str") addFormula(value.v);
        else if (key === "let" && value.k === "Obj") {
          for (const [, entry] of value.entries) {
            if (entry.k === "Str") addFormula(entry.v);
          }
        }
      }
    }
  });
}
function gcUnreachable(order, merged, asts, roots) {
  const reachable = /* @__PURE__ */ new Set();
  const queue = [];
  for (const root of roots) {
    if (!asts.has(root) || reachable.has(root)) continue;
    reachable.add(root);
    queue.push(root);
  }
  if (queue.length === 0) return;
  while (queue.length > 0) {
    const id = queue.pop();
    const ast = asts.get(id);
    if (!ast) continue;
    const refs = /* @__PURE__ */ new Set();
    collectRefs(ast, refs);
    for (const ref of refs) {
      if (!reachable.has(ref) && asts.has(ref)) {
        reachable.add(ref);
        queue.push(ref);
      }
    }
  }
  for (const id of [...order]) {
    if (reachable.has(id)) continue;
    merged.delete(id);
    order.splice(order.indexOf(id), 1);
  }
}
function mergeStatements(existing, patch, rootId = "root") {
  const existingStmts = parseStatements(existing);
  const patchStmts = parseStatements(patch);
  if (!existingStmts.length) {
    return patchStmts.map((stmt) => stmt.raw).join("\n");
  }
  if (!patchStmts.length) return existing;
  const merged = /* @__PURE__ */ new Map();
  const asts = /* @__PURE__ */ new Map();
  const order = [];
  for (const stmt of existingStmts) {
    if (!merged.has(stmt.id)) order.push(stmt.id);
    merged.set(stmt.id, stmt.raw);
    asts.set(stmt.id, stmt.ast);
  }
  for (const stmt of patchStmts) {
    if (stmt.deletes) {
      merged.delete(stmt.id);
      asts.delete(stmt.id);
      const index = order.indexOf(stmt.id);
      if (index !== -1) order.splice(index, 1);
      continue;
    }
    if (!merged.has(stmt.id)) {
      order.push(stmt.id);
    }
    merged.set(stmt.id, stmt.raw);
    asts.set(stmt.id, stmt.ast);
  }
  gcUnreachable(order, merged, asts, [rootId, TITLE_ID]);
  return order.filter((id) => merged.has(id)).map((id) => merged.get(id)).join("\n");
}
function lineAt(input, offset) {
  if (offset === void 0) return 1;
  let line = 1;
  for (let index = 0; index < offset && index < input.length; index += 1) {
    if (input[index] === "\n") line += 1;
  }
  return line;
}
function isFenceLine(input, offset) {
  if (offset === void 0) return false;
  const lineStart = input.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
  return input.slice(lineStart).trimStart().startsWith("`");
}
function mergePatch(existing, patch, rootId = "root") {
  const skipped = [];
  const patchStmts = parseStatements(patch, skipped);
  if (patchStmts.length === 0 && patch.trim() !== "") {
    const first = skipped[0];
    if (first !== void 0) return { error: `${first.reason} (line ${lineAt(patch, first.start)})` };
    const index = patch.split("\n").findIndex((line) => line.trim() !== "");
    return { error: `expected at least one "name = expression" statement (line ${index === -1 ? 1 : index + 1})` };
  }
  const dropped = skipped.find((line) => !isFenceLine(patch, line.start));
  if (dropped !== void 0) return { error: `${dropped.reason} (line ${lineAt(patch, dropped.start)})` };
  const brokenTitle = patchStmts.find((stmt) => stmt.id === TITLE_ID && stmt.problem !== void 0);
  if (brokenTitle !== void 0) return { error: `title: ${brokenTitle.problem} (line ${lineAt(patch, brokenTitle.start)})` };
  return { source: mergeStatements(existing, patch, rootId) };
}
function patchRewritesTitle(patch) {
  return parseStatements(patch).some((stmt) => stmt.id === TITLE_ID);
}
function withTitleStatement(source, title) {
  const statement = `${TITLE_ID} = ${JSON.stringify(title)}`;
  const parsed = parseStatements(source);
  const rows = parsed.map((stmt) => stmt.id === TITLE_ID ? statement : stmt.raw);
  return parsed.some((stmt) => stmt.id === TITLE_ID) ? rows.join("\n") : [statement, ...rows].join("\n");
}
export {
  mergePatch,
  mergeStatements,
  patchRewritesTitle,
  withTitleStatement
};
