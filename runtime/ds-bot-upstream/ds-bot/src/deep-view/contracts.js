const PLUGIN_NAME = "@klarkxy/dsh-deep-view";
const RPC_CHANNEL = "/dsh-deep-view";
const VIEW_OWNER = "dsh-deep-view";
const CANVAS_OWNER = "deep-view/canvas";
const WIDGET_OWNER = "deep-view/widget";
const INLINE_HTML_MAX_CHARS = 128 * 1024;
const HOST_SERVICE = "dshDeepView";
function isSourceItem(item) {
  return item !== null && typeof item === "object" && "url" in item;
}
function isStepItem(item) {
  return item !== null && typeof item === "object" && !("url" in item);
}
const CANVAS_WIDTH_MIN = 240;
const CANVAS_WIDTH_MAX = 1200;
function clampCanvasPreferredWidth(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return void 0;
  return Math.round(Math.min(CANVAS_WIDTH_MAX, Math.max(CANVAS_WIDTH_MIN, value)));
}
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export {
  CANVAS_OWNER,
  CANVAS_WIDTH_MAX,
  CANVAS_WIDTH_MIN,
  HOST_SERVICE,
  INLINE_HTML_MAX_CHARS,
  PLUGIN_NAME,
  RPC_CHANNEL,
  VIEW_OWNER,
  WIDGET_OWNER,
  clampCanvasPreferredWidth,
  isRecord,
  isSourceItem,
  isStepItem
};
