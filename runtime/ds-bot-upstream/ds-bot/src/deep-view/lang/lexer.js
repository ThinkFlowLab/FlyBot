import { T } from "./tokens.js";
const NUMBER = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
function numberEnd(src, from) {
  NUMBER.lastIndex = from;
  const match = NUMBER.exec(src);
  return match === null ? -1 : from + match[0].length;
}
function tokenize(src) {
  const tokens = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    while (i < n && (src[i] === " " || src[i] === "	" || src[i] === "\r")) i++;
    if (i >= n) break;
    const c = src[i];
    if (c === "\n") {
      tokens.push({ t: T.Newline, start: i });
      i++;
      continue;
    }
    if (c === "(") {
      tokens.push({ t: T.LParen, start: i });
      i++;
      continue;
    }
    if (c === ")") {
      tokens.push({ t: T.RParen, start: i });
      i++;
      continue;
    }
    if (c === "[") {
      tokens.push({ t: T.LBrack, start: i });
      i++;
      continue;
    }
    if (c === "]") {
      tokens.push({ t: T.RBrack, start: i });
      i++;
      continue;
    }
    if (c === "{") {
      tokens.push({ t: T.LBrace, start: i });
      i++;
      continue;
    }
    if (c === "}") {
      tokens.push({ t: T.RBrace, start: i });
      i++;
      continue;
    }
    if (c === ",") {
      tokens.push({ t: T.Comma, start: i });
      i++;
      continue;
    }
    if (c === ":") {
      tokens.push({ t: T.Colon, start: i });
      i++;
      continue;
    }
    if (c === "=") {
      if (i + 1 < n && src[i + 1] === "=") {
        tokens.push({ t: T.EqEq, start: i });
        i += 2;
      } else {
        tokens.push({ t: T.Equals, start: i });
        i++;
      }
      continue;
    }
    if (c === "!") {
      if (i + 1 < n && src[i + 1] === "=") {
        tokens.push({ t: T.NotEq, start: i });
        i += 2;
      } else {
        tokens.push({ t: T.Not, start: i });
        i++;
      }
      continue;
    }
    if (c === ">") {
      if (i + 1 < n && src[i + 1] === "=") {
        tokens.push({ t: T.GreaterEq, start: i });
        i += 2;
      } else {
        tokens.push({ t: T.Greater, start: i });
        i++;
      }
      continue;
    }
    if (c === "<") {
      if (i + 1 < n && src[i + 1] === "=") {
        tokens.push({ t: T.LessEq, start: i });
        i += 2;
      } else {
        tokens.push({ t: T.Less, start: i });
        i++;
      }
      continue;
    }
    if (c === "&") {
      if (i + 1 < n && src[i + 1] === "&") {
        tokens.push({ t: T.And, start: i });
        i += 2;
      } else i++;
      continue;
    }
    if (c === "|") {
      if (i + 1 < n && src[i + 1] === "|") {
        tokens.push({ t: T.Or, start: i });
        i += 2;
      } else i++;
      continue;
    }
    if (c === "." && numberEnd(src, i) < 0) {
      tokens.push({ t: T.Dot, start: i });
      i++;
      continue;
    }
    if (c === "?") {
      tokens.push({ t: T.Question, start: i });
      i++;
      continue;
    }
    if (c === "+") {
      tokens.push({ t: T.Plus, start: i });
      i++;
      continue;
    }
    if (c === "*") {
      if (i + 1 < n && src[i + 1] === "*") {
        tokens.push({ t: T.Pow, start: i });
        i += 2;
      } else {
        tokens.push({ t: T.Star, start: i });
        i++;
      }
      continue;
    }
    if (c === "^") {
      tokens.push({ t: T.Caret, start: i });
      i++;
      continue;
    }
    if (c === "#" || c === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/") {
      tokens.push({ t: T.Slash, start: i });
      i++;
      continue;
    }
    if (c === "%") {
      tokens.push({ t: T.Percent, start: i });
      i++;
      continue;
    }
    if (c === '"') {
      const start2 = i;
      i++;
      let isClosed = false;
      while (i < n) {
        if (src[i] === "\n") break;
        if (src[i] === "\\") {
          if (i + 1 < n && src[i + 1] === "\n") break;
          i += 2;
        } else if (src[i] === '"') {
          i++;
          isClosed = true;
          break;
        } else {
          i++;
        }
      }
      const rawString = src.slice(start2, i);
      try {
        const validJsonString = isClosed ? rawString : rawString + '"';
        tokens.push({ t: T.Str, v: JSON.parse(validJsonString), start: start2 });
      } catch {
        const stripped = rawString.replace(/^"|"$/g, "");
        tokens.push({ t: T.Str, v: stripped, start: start2 });
      }
      continue;
    }
    if (c === "'") {
      const start2 = i;
      i++;
      let result = "";
      while (i < n) {
        if (src[i] === "\n") break;
        if (src[i] === "\\") {
          if (i + 1 < n && src[i + 1] === "\n") break;
          i++;
          if (i < n) {
            const esc = src[i];
            if (esc === "'") result += "'";
            else if (esc === "\\") result += "\\";
            else if (esc === "n") result += "\n";
            else if (esc === "t") result += "	";
            else result += esc;
            i++;
          }
        } else if (src[i] === "'") {
          i++;
          break;
        } else {
          result += src[i];
          i++;
        }
      }
      tokens.push({ t: T.Str, v: result, start: start2 });
      continue;
    }
    if (c === "-") {
      const prev = tokens.length > 0 ? tokens[tokens.length - 1] : null;
      const afterValue = prev != null && (prev.t === T.Num || prev.t === T.Str || prev.t === T.Ident || prev.t === T.Type || prev.t === T.RParen || prev.t === T.RBrack || prev.t === T.True || prev.t === T.False || prev.t === T.Null);
      if (!afterValue && numberEnd(src, i + 1) >= 0) {
      } else {
        tokens.push({ t: T.Minus, start: i });
        i++;
        continue;
      }
    }
    const start = i;
    const end = numberEnd(src, c === "-" ? i + 1 : i);
    if (end >= 0) {
      i = end;
      const value = +src.slice(start, end);
      if (Number.isFinite(value)) tokens.push({ t: T.Num, v: value, start });
      continue;
    }
    const isAlpha = c >= "a" && c <= "z" || c >= "A" && c <= "Z" || c === "_";
    if (isAlpha) {
      const start2 = i;
      while (i < n && (src[i] >= "a" && src[i] <= "z" || src[i] >= "A" && src[i] <= "Z" || src[i] >= "0" && src[i] <= "9" || src[i] === "_"))
        i++;
      const word = src.slice(start2, i);
      if (word === "true") {
        tokens.push({ t: T.True, start: start2 });
        continue;
      }
      if (word === "false") {
        tokens.push({ t: T.False, start: start2 });
        continue;
      }
      if (word === "null") {
        tokens.push({ t: T.Null, start: start2 });
        continue;
      }
      const kind = c >= "A" && c <= "Z" ? T.Type : T.Ident;
      tokens.push({ t: kind, v: word, start: start2 });
      continue;
    }
    i++;
  }
  tokens.push({ t: T.EOF, start: n });
  return tokens;
}
export {
  tokenize
};
