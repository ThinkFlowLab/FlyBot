const TOKEN_NAME = /^--[a-zA-Z0-9_-]+$/;
const RESOLVED_COLOR = /^(rgb|rgba|#)/;
const CONCRETE_TOKEN_COLOR = /^(?:#[0-9a-f]{3,8}|rgba?\(\s*\d+(?:\.\d+)?(?:\s*,\s*|\s+)\d+(?:\.\d+)?(?:\s*,\s*|\s+)\d+(?:\.\d+)?(?:\s*[,/]\s*[\d.%]+)?\s*\))$/i;
function resolveCssColor(element, token, fallback) {
  try {
    if (element == null || typeof document === "undefined" || typeof getComputedStyle !== "function" || !TOKEN_NAME.test(token)) return fallback;
    const probe = document.createElement("span");
    probe.style.visibility = "hidden";
    probe.style.color = `var(${token})`;
    element.appendChild(probe);
    try {
      const color = getComputedStyle(probe).color.trim();
      return RESOLVED_COLOR.test(color) ? color : fallback;
    } finally {
      probe.remove();
    }
  } catch {
    return fallback;
  }
}
function resolveCssColors(element, entries) {
  const out = entries.map(([, fallback]) => fallback);
  try {
    if (element == null || entries.length === 0 || typeof document === "undefined" || typeof getComputedStyle !== "function") return out;
    const computed = getComputedStyle(element);
    const canReadProperty = typeof computed?.getPropertyValue === "function";
    const pending = [];
    for (let i = 0; i < entries.length; i++) {
      const [token, fallback] = entries[i];
      if (!TOKEN_NAME.test(token)) continue;
      if (canReadProperty) {
        const raw = computed.getPropertyValue(token).trim();
        if (CONCRETE_TOKEN_COLOR.test(raw)) {
          out[i] = raw;
          continue;
        }
      }
      const probe = document.createElement("span");
      probe.style.visibility = "hidden";
      probe.style.color = `var(${token})`;
      pending.push({ index: i, fallback, probe });
    }
    if (pending.length === 0) return out;
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < pending.length; i++) fragment.appendChild(pending[i].probe);
    element.appendChild(fragment);
    try {
      for (let i = 0; i < pending.length; i++) {
        const item = pending[i];
        const color = getComputedStyle(item.probe).color.trim();
        out[item.index] = RESOLVED_COLOR.test(color) ? color : item.fallback;
      }
    } finally {
      for (let i = 0; i < pending.length; i++) pending[i].probe.remove();
    }
    return out;
  } catch {
    return out;
  }
}
export {
  resolveCssColor,
  resolveCssColors
};
