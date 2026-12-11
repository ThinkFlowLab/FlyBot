const T = {
  Newline: 0,
  LParen: 1,
  // (
  RParen: 2,
  // )
  LBrack: 3,
  // [
  RBrack: 4,
  // ]
  LBrace: 5,
  // {
  RBrace: 6,
  // }
  Comma: 7,
  // ,
  Colon: 8,
  // :
  Equals: 9,
  // =
  True: 10,
  False: 11,
  Null: 12,
  EOF: 13,
  Str: 14,
  // carries string value
  Num: 15,
  // carries numeric value
  Ident: 16,
  // lowercase identifier — a reference or a formula function name
  Type: 17,
  // PascalCase identifier — a component name or a reference
  Dot: 18,
  // .
  Plus: 19,
  // +
  Minus: 20,
  // -
  Star: 21,
  // *
  Slash: 22,
  // /
  Percent: 23,
  // %
  EqEq: 24,
  // ==
  NotEq: 25,
  // !=
  Greater: 26,
  // >
  Less: 27,
  // <
  GreaterEq: 28,
  // >=
  LessEq: 29,
  // <=
  And: 30,
  // &&
  Or: 31,
  // ||
  Not: 32,
  // !
  Question: 33,
  // ?
  Pow: 34,
  // **
  Caret: 35
  // ^
};
export {
  T
};
