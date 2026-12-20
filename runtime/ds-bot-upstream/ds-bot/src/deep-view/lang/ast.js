function walkAST(node, visit) {
  const stack = [node];
  while (stack.length > 0) {
    const current = stack.pop();
    visit(current);
    switch (current.k) {
      case "Comp":
      case "Call":
        for (let i = current.args.length - 1; i >= 0; i -= 1) stack.push(current.args[i]);
        break;
      case "Arr":
        for (let i = current.els.length - 1; i >= 0; i -= 1) stack.push(current.els[i]);
        break;
      case "Obj":
        for (let i = current.entries.length - 1; i >= 0; i -= 1) stack.push(current.entries[i][1]);
        break;
      case "BinOp":
        stack.push(current.right, current.left);
        break;
      case "UnaryOp":
        stack.push(current.operand);
        break;
      case "Ternary":
        stack.push(current.else, current.then, current.cond);
        break;
    }
  }
}
const MAX_LITERAL_DEPTH = 64;
function literalValue(node, depth = 0) {
  if (depth > MAX_LITERAL_DEPTH) return void 0;
  switch (node.k) {
    case "Str":
    case "Num":
    case "Bool":
      return { v: node.v };
    case "Null":
      return { v: null };
    case "Arr": {
      const v = [];
      for (const element of node.els) {
        const literal = literalValue(element, depth + 1);
        if (!literal) return void 0;
        v.push(literal.v);
      }
      return { v };
    }
    case "Obj": {
      const v = {};
      for (const [key, entry] of node.entries) {
        const literal = literalValue(entry, depth + 1);
        if (!literal) return void 0;
        Object.defineProperty(v, key, { value: literal.v, writable: true, enumerable: true, configurable: true });
      }
      return { v };
    }
    default:
      return void 0;
  }
}
export {
  literalValue,
  walkAST
};
