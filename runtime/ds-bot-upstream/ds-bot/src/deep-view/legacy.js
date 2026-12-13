import { jsonrepair } from "jsonrepair";
import { REMOVED_CHART_KIND_SET, REMOVED_COMPONENT_SET } from "./core/index.js";
import { isRecord } from "./contracts.js";
import { literalValue, walkAST } from "./lang/ast.js";
import { parseDeepUiLang } from "./lang/index.js";
const MAX_SCAN_NODES = 64;
const MAX_SCAN_DEPTH = 8;
const MAX_SUMMARY_LINES = 8;
const MAX_LINE_CHARS = 160;
const MAX_RAW_CHARS = 8e3;
function pushLine(lines, seen, raw) {
  if (lines.length >= MAX_SUMMARY_LINES || typeof raw !== "string") return;
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean === "" || seen.has(clean)) return;
  seen.add(clean);
  lines.push(clean.length <= MAX_LINE_CHARS ? clean : `${clean.slice(0, MAX_LINE_CHARS)}\u2026`);
}
function readLegacyView(title, sent) {
  const types = /* @__PURE__ */ new Set();
  const lines = [];
  const seenLines = /* @__PURE__ */ new Set();
  let visited = 0;
  const visit = (node, depth) => {
    if (depth > MAX_SCAN_DEPTH || visited >= MAX_SCAN_NODES || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth);
      return;
    }
    visited += 1;
    const record = node;
    const rawType = typeof record.type === "string" ? record.type.trim() : "";
    const lowerType = rawType.toLowerCase();
    if (lowerType !== "" && REMOVED_COMPONENT_SET.has(lowerType)) {
      types.add(rawType);
    } else if (lowerType === "chart" && typeof record.kind === "string") {
      const kind = record.kind.trim().toLowerCase();
      if (REMOVED_CHART_KIND_SET.has(kind)) types.add(`chart:${kind}`);
    }
    for (const key of ["label", "text", "caption", "subtitle", "summary", "front", "back"]) {
      pushLine(lines, seenLines, record[key]);
    }
    for (const key of ["children", "items", "columns", "questions", "cards", "actions", "events", "boxes", "links", "tasks"]) {
      if (record[key] !== void 0) visit(record[key], depth + 1);
    }
  };
  visit(sent, 0);
  if (types.size === 0) return null;
  const named = typeof title === "string" && title.trim() !== "" ? title.trim() : isRecord(sent) && typeof sent.title === "string" && sent.title.trim() !== "" ? sent.title.trim() : "";
  let raw = "";
  try {
    raw = JSON.stringify(sent, null, 2)?.slice(0, MAX_RAW_CHARS) ?? "";
  } catch {
    raw = "";
  }
  return {
    title: named,
    types: [...types],
    summaryLines: lines.filter((line) => line !== named),
    raw
  };
}
function fenceHead(body) {
  const lines = body.split("\n");
  let index = 0;
  while (index < lines.length && (lines[index].trim() === "" || /^\s*(?:#|\/\/)/.test(lines[index]))) index += 1;
  return lines.slice(index).join("\n").trimStart();
}
function readLegacyFence(code) {
  const head = fenceHead(code);
  if (head.startsWith("{")) {
    let payload;
    try {
      payload = JSON.parse(code);
    } catch {
      if (code.length > MAX_RAW_CHARS * 4) return null;
      try {
        payload = JSON.parse(jsonrepair(code));
      } catch {
        return null;
      }
    }
    const record = isRecord(payload) ? payload : void 0;
    const sent = record && Object.hasOwn(record, "view") ? record.view : payload;
    const title2 = record && Object.hasOwn(record, "view") ? record.title : void 0;
    return readLegacyView(title2, sent);
  }
  const parsed = parseDeepUiLang(code, true);
  const types = /* @__PURE__ */ new Set();
  const lines = [];
  const seenLines = /* @__PURE__ */ new Set();
  let title = "";
  const titleStmt = parsed.statements.get("title");
  if (titleStmt) {
    const lit = literalValue(titleStmt.expr);
    if (typeof lit?.v === "string") title = lit.v.trim();
  }
  for (const stmt of parsed.statements.values()) {
    if (stmt.id === "title") continue;
    walkAST(stmt.expr, (node) => {
      if (node.k === "Comp") {
        const lower = node.name.trim().toLowerCase();
        if (REMOVED_COMPONENT_SET.has(lower)) types.add(node.name);
        else if (lower === "chart" && node.args.length > 0) {
          const firstArg = node.args[0];
          let rawKind;
          const firstLit = literalValue(firstArg);
          if (typeof firstLit?.v === "string") {
            rawKind = firstLit.v;
          } else if (firstArg.k === "Obj") {
            const kindEntry = firstArg.entries.find(([k]) => k === "kind");
            const kindLit = kindEntry ? literalValue(kindEntry[1]) : void 0;
            if (typeof kindLit?.v === "string") rawKind = kindLit.v;
          }
          if (rawKind !== void 0 && REMOVED_CHART_KIND_SET.has(rawKind.trim().toLowerCase())) {
            types.add(`chart:${rawKind.trim().toLowerCase()}`);
          }
        }
      } else if (node.k === "Str") {
        pushLine(lines, seenLines, node.v);
      }
    });
  }
  if (types.size === 0) return null;
  return {
    title,
    types: [...types],
    summaryLines: lines.filter((line) => line !== title),
    raw: code.slice(0, MAX_RAW_CHARS)
  };
}
export {
  readLegacyFence,
  readLegacyView
};
