function printFormula(node) {
  return print(node, true);
}
function print(node, root) {
  switch (node.k) {
    case "Str":
      return quote(node.v);
    case "Num":
      return String(node.v);
    case "Bool":
      return node.v ? "true" : "false";
    case "Ref":
      return node.n;
    case "Call": {
      const args = [];
      for (const arg of node.args) {
        const text = print(arg, false);
        if (text === void 0) return void 0;
        args.push(text);
      }
      return `${node.name}(${args.join(", ")})`;
    }
    case "BinOp": {
      let left = print(node.left, false);
      const right = print(node.right, false);
      if (left === void 0 || right === void 0) return void 0;
      if ((node.op === "**" || node.op === "^") && node.left.k === "Num" && node.left.v < 0) left = `(${left})`;
      return wrap(`${left} ${node.op} ${right}`, root);
    }
    case "UnaryOp": {
      const operand = print(node.operand, false);
      if (operand === void 0) return void 0;
      return wrap(`${node.op}${operand}`, root);
    }
    case "Ternary": {
      const cond = print(node.cond, false);
      const yes = print(node.then, false);
      const no = print(node.else, false);
      if (cond === void 0 || yes === void 0 || no === void 0) return void 0;
      return wrap(`${cond} ? ${yes} : ${no}`, root);
    }
    default:
      return void 0;
  }
}
function wrap(text, root) {
  return root ? text : `(${text})`;
}
function quote(value) {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
export {
  printFormula
};
