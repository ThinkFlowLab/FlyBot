import { TABULAR_TYPES, asText, resolve, viewScope } from "../core/index.js";
import { chartData, chartMarkdown } from "./chart.jsx";
import { english } from "./ui.jsx";
function hasTabular(view) {
  if (TABULAR_TYPES.has(view.type)) return true;
  return (view.children ?? []).some(hasTabular);
}
const mdCell = (value) => asText(value).replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
function cellMarkdownValue(cell, lookup) {
  if (cell !== null && typeof cell === "object" && !Array.isArray(cell) && cell.type === "badge") {
    return resolve(cell.text, lookup, "");
  }
  return resolve(cell, lookup, "");
}
function tableMarkdown(node, lookup) {
  const columns = Array.isArray(node.columns) ? node.columns : [];
  const rows = (Array.isArray(node.rows) ? node.rows : []).map((row) => (Array.isArray(row) ? row : []).map((cell) => cellMarkdownValue(cell, lookup)));
  if (columns.length === 0 && rows.length === 0) return void 0;
  const width = Math.max(columns.length, ...rows.map((row) => row.length), 1);
  const line = (cells) => "| " + Array.from({ length: width }, (_, index) => cells[index] ?? "").join(" | ") + " |";
  return [
    line(columns.map((column) => mdCell(column.label ?? column.key))),
    line(Array.from({ length: width }, () => "---")),
    ...rows.map((row) => line(row.map(mdCell)))
  ].join("\n");
}
function cardMarkdown(view, t = english, lookup = viewScope(view)) {
  const sections = [];
  const walk = (node) => {
    if (node.type === "table") {
      const table = tableMarkdown(node, lookup);
      if (table !== void 0) sections.push(table);
    } else if (node.type === "chart") {
      const data = chartData(node, lookup);
      if (data.categories.length > 0 || data.scatter !== void 0 && data.scatter.points.length > 0) {
        sections.push(chartMarkdown(data, t));
      }
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(view);
  return sections.join("\n\n");
}
export {
  cardMarkdown,
  hasTabular
};
