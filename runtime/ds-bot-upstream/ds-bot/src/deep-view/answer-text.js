import { ANSWER_TYPES, choiceValue, inputsSummary, validateViewAnswer, viewInputs } from "./core/index.js";
import { isRecord } from "./contracts.js";
function controls(view) {
  if (ANSWER_TYPES.has(view.type)) return [view];
  return (view.children ?? []).flatMap(controls);
}
function answerText(card, action, values) {
  const node = controls(card.view).find((item) => item.id === action);
  const lines = [card.title || "Deep View"];
  if (Array.isArray(values.selected)) lines.push(values.selected.map(String).join(", "));
  const inputs = inputsSummary(card.view, values.inputs);
  if (inputs) lines.push(inputs);
  if (node?.type === "submit") lines.push(node.label ?? "Submit");
  return lines.join("\n");
}
function parseLegacyInput(input, raw) {
  const unit = input.unit ? ` ${input.unit}` : "";
  if (unit && !raw.endsWith(unit)) return { ok: false };
  const value = unit ? raw.slice(0, -unit.length) : raw;
  switch (input.type) {
    case "input":
      return { ok: true, value };
    case "flow": {
      if (value === "No selection") return { ok: true, value: "" };
      const nodes = Array.isArray(input.nodes) ? input.nodes : [];
      const matches = nodes.filter((item) => item.label === value);
      return matches.length === 1 ? { ok: true, value: matches[0].id } : { ok: false };
    }
    case "map": {
      if (value === "No selection") return { ok: true, value: "" };
      const locations = Array.isArray(input.locations) ? input.locations : [];
      const matches = locations.filter((item) => item.label === value);
      return matches.length === 1 ? { ok: true, value: matches[0].id } : { ok: false };
    }
    case "math": {
      const points = Array.isArray(input.mathPoints) ? input.mathPoints : [];
      const result = {};
      const parts = value.split("), ");
      if (parts.length !== points.length) return { ok: false };
      for (let idx = 0; idx < points.length; idx += 1) {
        const point = points[idx];
        const label = point.label || point.id;
        const entry = idx < parts.length - 1 ? `${parts[idx]})` : parts[idx];
        const prefix = `${label}=(`;
        if (!entry.startsWith(prefix) || !entry.endsWith(")")) return { ok: false };
        const coords = entry.slice(prefix.length, -1).split(", ");
        if (coords.length !== 2) return { ok: false };
        const x = Number(coords[0]), y = Number(coords[1]);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false };
        result[point.id] = [x, y];
      }
      return { ok: true, value: result };
    }
    case "chart": {
      if (input.kind !== "scatter") return { ok: true, value: Number(value) };
      return value === "0 selected" ? { ok: true, value: [] } : { ok: false };
    }
    default:
      return { ok: true, value: Number(value) };
  }
}
function legacyAnswer(card, text) {
  if (text.startsWith("{")) {
    try {
      const data = JSON.parse(text);
      if (!isRecord(data) || data.kind !== "answer_to_pending_view" || data.tool !== "show_view" && data.tool !== "ask_view" || !Array.isArray(data.answers)) return null;
      const answer = data.answers.find((value) => isRecord(value) && value.id === card.id);
      if (!isRecord(answer) || typeof answer.action !== "string") return null;
      const values = validateViewAnswer(card.view, answer.action, answer.values);
      return values.error === void 0 ? { id: card.id, action: answer.action, values } : null;
    } catch {
      return null;
    }
  }
  const lines = text.split("\n");
  if (lines.shift() !== (card.title || "Deep View")) return null;
  const candidates = [];
  for (const node of controls(card.view)) {
    const rest = [...lines];
    const values = {};
    if (node.type === "options") {
      const line = rest.shift();
      if (line === void 0) continue;
      const labels = node.options?.map((option) => option.label) ?? [];
      if (node.multi && labels.some((label) => label.includes(", "))) continue;
      values.selected = node.multi ? line.split(", ") : [line];
    }
    const inputs = viewInputs(card.view);
    if (inputs.length) {
      const pairs = rest.shift()?.split("; ");
      if (!pairs || pairs.length !== inputs.length) continue;
      const sent = {};
      let valid = true;
      for (let i = 0; i < inputs.length; i++) {
        const input = inputs[i], prefix = `${input.label || input.id}=`;
        if (!pairs[i].startsWith(prefix)) {
          valid = false;
          break;
        }
        const value = pairs[i].slice(prefix.length);
        if (input.type === "toggle") sent[input.id] = value === "on" ? true : value === "off" ? false : void 0;
        else if (input.type === "choice") {
          const declared = input.options ?? [];
          if (input.multi === true) {
            if (value === "None") {
              sent[input.id] = [];
            } else if (declared.some((option) => option.label.includes(", "))) {
              valid = false;
              break;
            } else {
              const parts = value.split(", ");
              const mapped = [];
              for (const part of parts) {
                const matches = declared.filter((option) => option.label === part);
                if (matches.length === 1) mapped.push(choiceValue(matches[0]));
                else if (matches.length === 0 && input.allowCustom === true) mapped.push(part);
                else {
                  valid = false;
                  break;
                }
              }
              if (!valid) break;
              sent[input.id] = mapped;
            }
          } else {
            const choices = declared.filter((option) => option.label === value);
            sent[input.id] = choices.length === 1 ? choiceValue(choices[0]) : input.allowCustom === true ? value : void 0;
          }
        } else {
          const parsed = parseLegacyInput(input, value);
          if (!parsed.ok) {
            valid = false;
            break;
          }
          sent[input.id] = parsed.value;
        }
      }
      if (!valid) continue;
      values.inputs = sent;
    }
    if (node.type === "submit" && rest.shift() !== (node.label ?? "Submit")) continue;
    if (rest.length || !node.id) continue;
    const checked = validateViewAnswer(card.view, node.id, values);
    if (checked.error === void 0 && answerText(card, node.id, checked) === text) {
      candidates.push({ id: card.id, action: node.id, values: checked });
    }
  }
  return candidates.length === 1 ? candidates[0] : null;
}
export {
  answerText,
  legacyAnswer
};
