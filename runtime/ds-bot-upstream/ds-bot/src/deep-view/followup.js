const FOLLOWUP_MAX_CHARS = 400;
const FOLLOWUP_TITLE_MAX = 80;
const FOLLOWUP_LABEL_MAX = 120;
const FOLLOWUP_DETAIL_MAX = 120;
const SELECTION_MAX_CHARS = 600;
const ASK_NAME_MAX = 60;
const SELECTION_ACTIONS = ["explain", "draw", "example"];
const SELECTION_COPY_KEYS = {
  explain: "followupExplain",
  draw: "followupDraw",
  example: "followupExample"
};
function bounded(text, max, collapse) {
  const source = collapse ? text.replace(/\s+/gu, " ").trim() : text.trim();
  const chars = [...source];
  return chars.length <= max ? source : chars.slice(0, Math.max(0, max - 1)).join("").trimEnd() + "\u2026";
}
const clip = (text, max) => bounded(text, max, true);
const clipPassage = (text, max = SELECTION_MAX_CHARS) => bounded(text, max, false);
function askName(element, t) {
  return t("Ask about {label}", { label: clip(element.label, ASK_NAME_MAX) });
}
function followupText(title, element, t) {
  const label = clip(element.label, FOLLOWUP_LABEL_MAX);
  if (label === "") return void 0;
  const detail = clip([element.detail ?? "", element.value ?? ""].filter((part) => part.trim() !== "").join(" \xB7 "), FOLLOWUP_DETAIL_MAX);
  const heading = clip(title, FOLLOWUP_TITLE_MAX);
  if (heading !== "" && detail !== "") return t("About {label} in {title} ({detail}):", { label, title: heading, detail });
  if (heading !== "") return t("About {label} in {title}:", { label, title: heading });
  if (detail !== "") return t("About {label} ({detail}):", { label, detail });
  return t("About {label}:", { label });
}
function selectionFollowup(action, text, t) {
  const passage = clipPassage(text);
  return passage === "" ? void 0 : t(SELECTION_COPY_KEYS[action], { text: passage });
}
export {
  ASK_NAME_MAX,
  FOLLOWUP_DETAIL_MAX,
  FOLLOWUP_LABEL_MAX,
  FOLLOWUP_MAX_CHARS,
  FOLLOWUP_TITLE_MAX,
  SELECTION_ACTIONS,
  SELECTION_MAX_CHARS,
  askName,
  clip,
  clipPassage,
  followupText,
  selectionFollowup
};
