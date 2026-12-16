const WORKSPACE_IMAGE_PATH = /^(?![/\\])(?!.*(?:^|\/)\.\.(?:\/|$))[\p{L}\p{N}._-][\p{L}\p{N}._\/-]*\.(?:png|jpe?g|gif|webp|avif)$/iu;
const IMAGE_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif"
};
function isWorkspaceImagePath(value) {
  return typeof value === "string" && value.length <= 200 && !value.includes("\\") && !value.includes("\0") && WORKSPACE_IMAGE_PATH.test(value);
}
const MAX_CACHED_IMAGES = 64;
let currentRead;
const listeners = /* @__PURE__ */ new Set();
const live = /* @__PURE__ */ new Set();
function disposeWorkspaceImageResolvers() {
  for (const resolver of [...live]) resolver.dispose();
}
function setWorkspaceImageReader(read) {
  currentRead = read;
  for (const listener of [...listeners]) listener();
}
function getWorkspaceImageReader() {
  return currentRead;
}
function subscribeWorkspaceImageReader(listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function createWorkspaceImageResolver(getRead, sessionId) {
  const cache = /* @__PURE__ */ new Map();
  const urlsByPath = /* @__PURE__ */ new Map();
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  let disposed = false;
  const revoke = (url) => {
    if (typeof URL === "function" && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
  };
  const resolve = async (src) => {
    if (disposed || !isWorkspaceImagePath(src)) return void 0;
    const hit = cache.get(src);
    if (hit !== void 0) return hit;
    const pending = (async () => {
      const read = getRead();
      if (read === void 0 || typeof URL !== "function" || typeof URL.createObjectURL !== "function" || typeof Blob !== "function") return void 0;
      try {
        const result = await read(sessionId, src, {}, controller?.signal);
        if (!result?.ok) return void 0;
        const extension = src.slice(src.lastIndexOf(".") + 1).toLowerCase();
        const url2 = URL.createObjectURL(new Blob([result.value.data], { type: IMAGE_TYPES[extension] ?? "application/octet-stream" }));
        if (disposed) {
          revoke(url2);
          return void 0;
        }
        urlsByPath.set(src, url2);
        while (urlsByPath.size > MAX_CACHED_IMAGES) {
          const oldest = urlsByPath.keys().next().value;
          if (oldest === void 0) break;
          const oldUrl = urlsByPath.get(oldest);
          urlsByPath.delete(oldest);
          cache.delete(oldest);
          if (oldUrl !== void 0) revoke(oldUrl);
        }
        return url2;
      } catch {
        return void 0;
      }
    })();
    cache.set(src, pending);
    const url = await pending;
    if (url === void 0) cache.delete(src);
    return url;
  };
  const dispose = () => {
    disposed = true;
    controller?.abort();
    cache.clear();
    for (const url of urlsByPath.values()) revoke(url);
    urlsByPath.clear();
    live.delete(resolver);
  };
  const resolver = Object.assign(resolve, { dispose });
  live.add(resolver);
  return resolver;
}
export {
  createWorkspaceImageResolver,
  disposeWorkspaceImageResolvers,
  getWorkspaceImageReader,
  isWorkspaceImagePath,
  setWorkspaceImageReader,
  subscribeWorkspaceImageReader
};
