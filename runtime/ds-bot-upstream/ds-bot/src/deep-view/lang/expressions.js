import { T } from "./tokens.js";
const PREC_TERNARY = 1;
const PREC_OR = 2;
const PREC_AND = 3;
const PREC_EQ = 4;
const PREC_CMP = 5;
const PREC_ADD = 6;
const PREC_MUL = 7;
const MAX_EXPR_DEPTH = 64;
const isPower = (tok) => tok?.t === T.Pow || tok?.t === T.Caret;
const PUNCTUATION = {
  [T.LParen]: '"("',
  [T.RParen]: '")"',
  [T.LBrack]: '"["',
  [T.RBrack]: '"]"',
  [T.LBrace]: '"{"',
  [T.RBrace]: '"}"',
  [T.Comma]: '","',
  [T.Colon]: '":"',
  [T.Equals]: '"="',
  [T.Dot]: '"."',
  [T.Plus]: '"+"',
  [T.Minus]: '"-"',
  [T.Star]: '"*"',
  [T.Slash]: '"/"',
  [T.Percent]: '"%"',
  [T.EqEq]: '"=="',
  [T.NotEq]: '"!="',
  [T.Greater]: '">"',
  [T.Less]: '"<"',
  [T.GreaterEq]: '">="',
  [T.LessEq]: '"<="',
  [T.And]: '"&&"',
  [T.Or]: '"||"',
  [T.Not]: '"!"',
  [T.Question]: '"?"',
  [T.Pow]: '"**"',
  [T.Caret]: '"^"'
};
function tokenText(tok) {
  if (tok.t === T.Newline || tok.t === T.EOF) return "end of line";
  if (tok.t === T.Str) return JSON.stringify(tok.v);
  if (tok.t === T.Num) return String(tok.v);
  if (tok.t === T.Ident || tok.t === T.Type) return String(tok.v);
  if (tok.t === T.True) return "true";
  if (tok.t === T.False) return "false";
  if (tok.t === T.Null) return "null";
  return PUNCTUATION[tok.t] ?? "token";
}
function parseExpressionChecked(tokens) {
  let pos = 0;
  let problem;
  const fail = (message) => {
    problem ??= message;
  };
  const cur = () => tokens[pos] ?? { t: T.EOF };
  const adv = () => {
    const tok = cur();
    pos++;
    return tok;
  };
  function getInfixPrec(tok) {
    switch (tok.t) {
      case T.Question:
        return PREC_TERNARY;
      case T.Or:
        return PREC_OR;
      case T.And:
        return PREC_AND;
      case T.EqEq:
      case T.NotEq:
        return PREC_EQ;
      case T.Greater:
      case T.Less:
      case T.GreaterEq:
      case T.LessEq:
        return PREC_CMP;
      case T.Plus:
      case T.Minus:
        return PREC_ADD;
      case T.Star:
      case T.Slash:
      case T.Percent:
        return PREC_MUL;
      default:
        return 0;
    }
  }
  let depth = 0;
  function parseExpr(minPrec = 0) {
    if (depth >= MAX_EXPR_DEPTH) {
      fail(`expression nesting exceeds limit of ${MAX_EXPR_DEPTH}`);
      pos = tokens.length;
      return { k: "Null" };
    }
    depth += 1;
    try {
      let left = parsePrefix();
      while (getInfixPrec(cur()) > minPrec) {
        left = parseInfix(left);
      }
      return left;
    } finally {
      depth -= 1;
    }
  }
  function parsePrefix() {
    return parseUnary();
  }
  function parseUnary() {
    if (depth >= MAX_EXPR_DEPTH) {
      fail(`expression nesting exceeds limit of ${MAX_EXPR_DEPTH}`);
      pos = tokens.length;
      return { k: "Null" };
    }
    const tok = cur();
    if (tok.t === T.Not || tok.t === T.Minus || tok.t === T.Plus) {
      const op = tok.t === T.Not ? "!" : tok.t === T.Minus ? "-" : "+";
      adv();
      depth += 1;
      try {
        return { k: "UnaryOp", op, operand: parseUnary() };
      } finally {
        depth -= 1;
      }
    }
    if (tok.t === T.Num && tok.v < 0 && isPower(tokens[pos + 1])) {
      const base = adv();
      const op = adv();
      const power = {
        k: "BinOp",
        op: op.t === T.Pow ? "**" : "^",
        left: { k: "Num", v: -base.v },
        right: parseUnary()
      };
      return { k: "UnaryOp", op: "-", operand: power };
    }
    return parsePower();
  }
  function parsePower() {
    const left = parsePrimary();
    const tok = cur();
    if (tok.t === T.Pow || tok.t === T.Caret) {
      adv();
      return { k: "BinOp", op: tok.t === T.Pow ? "**" : "^", left, right: parseUnary() };
    }
    return left;
  }
  function parsePrimary() {
    const tok = cur();
    if (tok.t === T.Str) {
      adv();
      return { k: "Str", v: tok.v };
    }
    if (tok.t === T.Num) {
      adv();
      return { k: "Num", v: tok.v };
    }
    if (tok.t === T.True) {
      adv();
      return { k: "Bool", v: true };
    }
    if (tok.t === T.False) {
      adv();
      return { k: "Bool", v: false };
    }
    if (tok.t === T.Null) {
      adv();
      return { k: "Null" };
    }
    if (tok.t === T.LBrack) return parseArr();
    if (tok.t === T.LBrace) return parseObj();
    if (tok.t === T.Type) {
      const name = tok.v;
      if (tokens[pos + 1]?.t === T.LParen) return parseCall("Comp");
      adv();
      return { k: "Ref", n: name };
    }
    if (tok.t === T.Ident) {
      const name = tok.v;
      if (tokens[pos + 1]?.t === T.LParen) return parseCall("Call");
      adv();
      return { k: "Ref", n: name };
    }
    if (tok.t === T.LParen) {
      adv();
      const inner = parseExpr(0);
      if (cur().t === T.RParen) adv();
      else fail('unclosed "("');
      return inner;
    }
    fail(`unexpected ${tokenText(tok)}`);
    adv();
    return { k: "Null" };
  }
  function parseInfix(left) {
    const tok = cur();
    if (tok.t === T.Plus) {
      adv();
      return { k: "BinOp", op: "+", left, right: parseExpr(PREC_ADD) };
    }
    if (tok.t === T.Minus) {
      adv();
      return { k: "BinOp", op: "-", left, right: parseExpr(PREC_ADD) };
    }
    if (tok.t === T.Star) {
      adv();
      return { k: "BinOp", op: "*", left, right: parseExpr(PREC_MUL) };
    }
    if (tok.t === T.Slash) {
      adv();
      return { k: "BinOp", op: "/", left, right: parseExpr(PREC_MUL) };
    }
    if (tok.t === T.Percent) {
      adv();
      return { k: "BinOp", op: "%", left, right: parseExpr(PREC_MUL) };
    }
    if (tok.t === T.EqEq) {
      adv();
      return { k: "BinOp", op: "==", left, right: parseExpr(PREC_EQ) };
    }
    if (tok.t === T.NotEq) {
      adv();
      return { k: "BinOp", op: "!=", left, right: parseExpr(PREC_EQ) };
    }
    if (tok.t === T.Greater) {
      adv();
      return { k: "BinOp", op: ">", left, right: parseExpr(PREC_CMP) };
    }
    if (tok.t === T.Less) {
      adv();
      return { k: "BinOp", op: "<", left, right: parseExpr(PREC_CMP) };
    }
    if (tok.t === T.GreaterEq) {
      adv();
      return { k: "BinOp", op: ">=", left, right: parseExpr(PREC_CMP) };
    }
    if (tok.t === T.LessEq) {
      adv();
      return { k: "BinOp", op: "<=", left, right: parseExpr(PREC_CMP) };
    }
    if (tok.t === T.And) {
      adv();
      return { k: "BinOp", op: "&&", left, right: parseExpr(PREC_AND) };
    }
    if (tok.t === T.Or) {
      adv();
      return { k: "BinOp", op: "||", left, right: parseExpr(PREC_OR) };
    }
    if (tok.t === T.Question) {
      adv();
      const then = parseExpr(0);
      if (cur().t === T.Colon) adv();
      else fail('expected ":" in the conditional expression');
      const els = parseExpr(0);
      return { k: "Ternary", cond: left, then, else: els };
    }
    return left;
  }
  function parseCall(kind) {
    const name = cur().v;
    adv();
    if (cur().t !== T.LParen) {
      fail(`expected "(" after ${name}`);
      return kind === "Comp" ? { k: "Comp", name, args: [] } : { k: "Call", name, args: [] };
    }
    adv();
    const args = [];
    while (cur().t !== T.RParen && cur().t !== T.EOF) {
      args.push(parseExpr(0));
      if (cur().t === T.Comma) {
        adv();
        continue;
      }
      if (cur().t !== T.RParen) {
        fail(`unexpected ${tokenText(cur())}`);
        break;
      }
    }
    if (cur().t === T.RParen) adv();
    else fail('unclosed "("');
    return kind === "Comp" ? { k: "Comp", name, args } : { k: "Call", name, args };
  }
  function parseArr() {
    adv();
    const els = [];
    while (cur().t !== T.RBrack && cur().t !== T.EOF) {
      els.push(parseExpr(0));
      if (cur().t === T.Comma) {
        adv();
        continue;
      }
      if (cur().t !== T.RBrack) {
        fail(`unexpected ${tokenText(cur())}`);
        break;
      }
    }
    if (cur().t === T.RBrack) adv();
    else fail('unclosed "["');
    return { k: "Arr", els };
  }
  function parseObj() {
    adv();
    const entries = [];
    while (cur().t !== T.RBrace && cur().t !== T.EOF) {
      const kt = cur();
      if (kt.t === T.Ident || kt.t === T.Str || kt.t === T.Type || kt.t === T.Num) {
        adv();
        const key = String(kt.v);
        if (cur().t === T.Colon) adv();
        else fail(`expected ":" after ${key}`);
        entries.push([key, parseExpr(0)]);
      } else {
        fail(`unexpected ${tokenText(kt)} where an object key belongs`);
        adv();
        break;
      }
      if (cur().t === T.Comma) {
        adv();
        continue;
      }
      if (cur().t !== T.RBrace) {
        fail(`unexpected ${tokenText(cur())}`);
        break;
      }
    }
    if (cur().t === T.RBrace) adv();
    else fail('unclosed "{"');
    return { k: "Obj", entries };
  }
  const node = parseExpr(0);
  if (problem === void 0 && pos < tokens.length) fail(`unexpected ${tokenText(cur())}`);
  return problem === void 0 ? { node } : { node, problem };
}
function parseExpression(tokens) {
  return parseExpressionChecked(tokens).node;
}
export {
  parseExpression,
  parseExpressionChecked
};
