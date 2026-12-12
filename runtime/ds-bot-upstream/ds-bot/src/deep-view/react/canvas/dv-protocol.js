import { isRecord } from "../../contracts.js";
const DV_REQUEST_EVENT = "dvui-dv-request";
const DV_RESPONSE_EVENT = "dvui-dv-response";
const DV_METHODS = ["ask", "openSidebar", "reportError"];
const DV_ID_MAX_CHARS = 64;
const DV_ASK_MAX_CHARS = 4e3;
const DV_ERROR_MAX_CHARS = 1e3;
function dvRequestOf(data, nonce) {
  if (!isRecord(data) || data.type !== DV_REQUEST_EVENT || data.nonce !== nonce) return void 0;
  if (typeof data.id !== "string" || data.id === "" || data.id.length > DV_ID_MAX_CHARS) return void 0;
  const method = data.method;
  if (typeof method !== "string" || !DV_METHODS.includes(method)) return void 0;
  return { id: data.id, method, params: isRecord(data.params) ? data.params : {} };
}
function dvResponseMessage(nonce, id, reply) {
  return reply.ok ? { type: DV_RESPONSE_EVENT, nonce, id, ok: true, value: reply.value } : { type: DV_RESPONSE_EVENT, nonce, id, ok: false, error: reply.error };
}
function dvTextOf(value, max) {
  if (typeof value !== "string") return void 0;
  const text = value.trim();
  return text !== "" && text.length <= max ? text : void 0;
}
export {
  DV_ASK_MAX_CHARS,
  DV_ERROR_MAX_CHARS,
  DV_ID_MAX_CHARS,
  DV_METHODS,
  DV_REQUEST_EVENT,
  DV_RESPONSE_EVENT,
  dvRequestOf,
  dvResponseMessage,
  dvTextOf
};
