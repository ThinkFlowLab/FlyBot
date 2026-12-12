import { parseExpressionChecked } from "./expressions.js";
import { tokenize } from "./lexer.js";
import { autoClose, split } from "./statements.js";
function stripLineComment(line) {
  let inStr = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inStr) {
      if (c === "\\" && i + 1 < line.length) {
        i++;
        continue;
      }
      if (c === inStr) inStr = false;
      continue;
    }
    if (c === '"' || c === "'") {
      inStr = c;
      continue;
    }
    if (c === "/" && line[i + 1] === "/") {
      return line.substring(0, i).trimEnd();
    }
    if (c === "#") {
      return line.substring(0, i).trimEnd();
    }
  }
  return line;
}
function stripComments(input) {
  let out = "";
  let pos = 0;
  while (pos <= input.length) {
    const nl = input.indexOf("\n", pos);
    if (nl === -1) {
      out += stripLineComment(input.slice(pos));
      break;
    }
    out += stripLineComment(input.slice(pos, nl)) + "\n";
    pos = nl + 1;
  }
  return out;
}
function nextLineStartsStatement(text, from) {
  let at = from;
  while (at < text.length) {
    const end = text.indexOf("\n", at);
    const line = text.slice(at, end === -1 ? text.length : end);
    if (line.trim() !== "") return /^[ \t]*[A-Za-z_][A-Za-z0-9_]*[ \t]*=/.test(line);
    if (end === -1) return false;
    at = end + 1;
  }
  return false;
}
function preprocess(input) {
  return stripComments(input);
}
function createStreamParser() {
  let buf = "";
  let rawCleanedEnd = 0;
  let cleanedPrefix = "";
  let cleaned = "";
  let completedEnd = 0;
  let completedLine = 1;
  let completedVersion = 0;
  const completed = /* @__PURE__ */ new Map();
  let completedDropped = [];
  function lineAt(offset) {
    const start = offset >= completedEnd ? completedEnd : 0;
    let line = offset >= completedEnd ? completedLine : 1;
    const limit = offset < cleaned.length ? offset : cleaned.length;
    for (let index = start; index < limit; index += 1) {
      if (cleaned[index] === "\n") line += 1;
    }
    return line;
  }
  function addStatements(text, base, into, dropped) {
    if (text.trim() === "") return 0;
    let added = 0;
    const skipped = [];
    for (const stmt of split(tokenize(text), skipped)) {
      const line = lineAt(base + (stmt.start ?? 0));
      const source = text.slice(stmt.start ?? 0, stmt.end ?? text.length);
      if (autoClose(source).wasIncomplete) {
        dropped.push({ line, id: stmt.id, reason: "unclosed string or bracket" });
        continue;
      }
      const parsed = parseExpressionChecked(stmt.tokens);
      if (parsed.problem !== void 0) {
        dropped.push({ line, id: stmt.id, reason: parsed.problem });
        continue;
      }
      into.set(stmt.id, { id: stmt.id, expr: parsed.node, line });
      added += 1;
    }
    for (const skip of skipped) dropped.push({ line: lineAt(base + (skip.start ?? 0)), reason: skip.reason });
    return added;
  }
  function refreshCleaned() {
    const lastNl = buf.lastIndexOf("\n");
    if (lastNl >= rawCleanedEnd) {
      let pos = rawCleanedEnd;
      while (pos <= lastNl) {
        const nl = buf.indexOf("\n", pos);
        cleanedPrefix += stripLineComment(buf.slice(pos, nl)) + "\n";
        pos = nl + 1;
      }
      rawCleanedEnd = lastNl + 1;
    }
    const tail = rawCleanedEnd < buf.length ? stripLineComment(buf.slice(rawCleanedEnd)) : "";
    cleaned = tail === "" ? cleanedPrefix : cleanedPrefix + tail;
  }
  function advanceCompletedWatermark(nextEnd) {
    for (let index = completedEnd; index < nextEnd; index += 1) {
      if (cleaned[index] === "\n") completedLine += 1;
    }
    completedEnd = nextEnd;
  }
  function scanNewCompleted(complete) {
    let depth = 0;
    let ternaryDepth = 0;
    let inStr = false;
    let esc = false;
    let stmtStart = completedEnd;
    for (let i = completedEnd; i < cleaned.length; i++) {
      const c = cleaned[i];
      const wasEscaped = esc;
      esc = false;
      if (inStr) {
        if (!wasEscaped && c === inStr) {
          inStr = false;
          continue;
        }
        if (c === "\n" && nextLineStartsStatement(cleaned, i + 1)) {
          inStr = false;
        } else {
          if (!wasEscaped && c === "\\") esc = true;
          continue;
        }
      } else if (c === '"' || c === "'") {
        inStr = c;
        continue;
      }
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") depth = Math.max(0, depth - 1);
      else if (c === "?" && depth === 0) ternaryDepth++;
      else if (c === ":" && depth === 0 && ternaryDepth > 0) ternaryDepth--;
      else if (c === "\n" && depth <= 0 && ternaryDepth <= 0) {
        let peek = i + 1;
        while (peek < cleaned.length && (cleaned[peek] === " " || cleaned[peek] === "	" || cleaned[peek] === "\r" || cleaned[peek] === "\n"))
          peek++;
        if (!complete && peek >= cleaned.length) {
          break;
        }
        if (peek < cleaned.length && (cleaned[peek] === "?" || cleaned[peek] === ":")) {
          continue;
        }
        const droppedBefore = completedDropped.length;
        const added = addStatements(cleaned.slice(stmtStart, i), stmtStart, completed, completedDropped);
        if (added > 0 || completedDropped.length !== droppedBefore) completedVersion += 1;
        stmtStart = i + 1;
        advanceCompletedWatermark(i + 1);
      }
    }
    return stmtStart;
  }
  function currentResult(complete = false) {
    refreshCleaned();
    const pendingStart = scanNewCompleted(complete);
    const statements = new Map(completed);
    const dropped = [...completedDropped];
    let incomplete = false;
    const pendingText = cleaned.slice(pendingStart);
    if (pendingText.trim() !== "") {
      if (autoClose(pendingText).wasIncomplete) incomplete = true;
      const before = dropped.length;
      addStatements(pendingText, pendingStart, statements, dropped);
      for (let index = before; index < dropped.length; index += 1) {
        if (dropped[index].reason === "unclosed string or bracket") incomplete = true;
      }
    }
    return { statements, dropped, incomplete, count: statements.size };
  }
  function reset() {
    buf = "";
    rawCleanedEnd = 0;
    cleanedPrefix = "";
    cleaned = "";
    completedEnd = 0;
    completedLine = 1;
    completedVersion += 1;
    completed.clear();
    completedDropped = [];
  }
  function stepStreaming(fullText, cachedVersion, cachedIncomplete, cachedPendingKey) {
    if (fullText.length < buf.length || !fullText.startsWith(buf)) reset();
    buf = fullText;
    refreshCleaned();
    const pendingStart = scanNewCompleted(false);
    const pendingText = cleaned.slice(pendingStart);
    const pendingTrimmed = pendingText.trim();
    if (pendingTrimmed === "") {
      if (completedVersion === cachedVersion && !cachedIncomplete && cachedPendingKey === "") return { unchanged: true };
      const statements2 = new Map(completed);
      return {
        unchanged: false,
        parse: { statements: statements2, dropped: [...completedDropped], incomplete: false, count: statements2.size },
        cacheable: true,
        version: completedVersion,
        incomplete: false,
        pendingKey: ""
      };
    }
    const closed = autoClose(pendingText);
    if (closed.wasIncomplete && pendingText.indexOf("\n") === -1) {
      if (completedVersion === cachedVersion && cachedIncomplete && cachedPendingKey === "") return { unchanged: true };
      const statements2 = new Map(completed);
      return {
        unchanged: false,
        parse: { statements: statements2, dropped: [...completedDropped], incomplete: true, count: statements2.size },
        cacheable: true,
        version: completedVersion,
        incomplete: true,
        pendingKey: ""
      };
    }
    if (completedVersion === cachedVersion && pendingTrimmed === cachedPendingKey) {
      return { unchanged: true };
    }
    const statements = new Map(completed);
    const dropped = [...completedDropped];
    let incomplete = closed.wasIncomplete;
    const before = dropped.length;
    const added = addStatements(pendingText, pendingStart, statements, dropped);
    for (let index = before; index < dropped.length; index += 1) {
      if (dropped[index].reason === "unclosed string or bracket") incomplete = true;
    }
    if (added === 0 && completedVersion === cachedVersion && incomplete === cachedIncomplete && cachedPendingKey === "") {
      return { unchanged: true };
    }
    return {
      unchanged: false,
      parse: { statements, dropped, incomplete, count: statements.size },
      cacheable: true,
      version: completedVersion,
      incomplete,
      pendingKey: added === 0 ? "" : pendingTrimmed
    };
  }
  return {
    push(chunk, complete) {
      buf += chunk;
      return currentResult(complete);
    },
    set(fullText, complete) {
      if (fullText.length < buf.length || !fullText.startsWith(buf)) reset();
      buf = fullText;
      return currentResult(complete);
    },
    getResult: currentResult,
    stepStreaming
  };
}
export {
  createStreamParser,
  preprocess
};
