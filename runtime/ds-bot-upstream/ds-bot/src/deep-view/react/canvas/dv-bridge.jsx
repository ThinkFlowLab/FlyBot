import React, { useCallback, useEffect, useRef, useState } from "react";
import { useComposerDraftFill } from "../draft-fill.jsx";
import {
  DV_ASK_MAX_CHARS,
  DV_ERROR_MAX_CHARS,
  dvRequestOf,
  dvResponseMessage,
  dvTextOf
} from "./dv-protocol.js";
const refuse = (code, message) => ({ ok: false, error: { code, message } });
function useDvBridge(options) {
  const [status, setStatus] = useState();
  const draft = useComposerDraftFill(options.input, options.inputActions);
  const optionsRef = useRef(options);
  const draftRef = useRef(draft);
  optionsRef.current = options;
  draftRef.current = draft;
  const handle = useCallback(async (request) => {
    const options2 = optionsRef.current;
    if (request.method === "ask") {
      const text = dvTextOf(request.params.text, DV_ASK_MAX_CHARS);
      if (text === void 0) return refuse("invalid", `ask: expected a non-empty text of at most ${DV_ASK_MAX_CHARS} characters`);
      const outcome = draftRef.current.request(text);
      if (outcome === "filled") {
        setStatus({ copyKey: "filled", tone: "status" });
        return { ok: true, value: { status: "filled" } };
      }
      if (outcome === "conflict") {
        setStatus(void 0);
        return { ok: true, value: { status: "conflict" } };
      }
      if (outcome === "pending") return refuse("busy", "A draft confirmation is already waiting for the user");
      setStatus({ copyKey: "fillFailed", tone: "alert" });
      return refuse("unavailable", "The composer cannot take a draft right now");
    }
    if (request.method === "reportError") {
      const raw = typeof request.params.message === "string" ? request.params.message.trim() : "";
      const message = raw !== "" ? raw.slice(0, DV_ERROR_MAX_CHARS) : void 0;
      options2.reportError({ kind: "error", message: message ?? "Unknown sandbox error" });
      return { ok: true, value: { reported: true } };
    }
    if (!options2.openSidebar) {
      setStatus({ copyKey: "dvSidebarUnavailable", tone: "alert" });
      return refuse("unavailable", "This card has no sidebar target");
    }
    options2.openSidebar();
    return { ok: true, value: { opened: true } };
  }, []);
  const { live, nonce, hostNonce } = options;
  const outNonce = hostNonce ?? nonce;
  useEffect(() => {
    if (!live || nonce === void 0 || outNonce === void 0) return;
    const postReply = (target, id, reply) => {
      const current = optionsRef.current;
      if (!current.live || current.nonce !== nonce || current.iframeRef.current?.contentWindow !== target) return;
      try {
        target.postMessage(dvResponseMessage(outNonce, id, reply), "*");
      } catch {
      }
    };
    const listener = (event) => {
      const target = optionsRef.current.iframeRef.current?.contentWindow;
      if (!target || event.source !== target) return;
      const request = dvRequestOf(event.data, nonce);
      if (request === void 0) return;
      void handle(request).then(
        (reply) => {
          postReply(target, request.id, reply);
        },
        (error) => {
          postReply(target, request.id, refuse("internal", error instanceof Error ? error.message : String(error)));
        }
      );
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [live, nonce, outNonce, handle]);
  const resolveDraft = useCallback((replace) => {
    const accepted = draftRef.current.resolve(replace);
    setStatus({ copyKey: accepted ? "filled" : "fillFailed", tone: accepted ? "status" : "alert" });
    return accepted;
  }, []);
  const cancelDraft = useCallback(() => {
    draftRef.current.cancel();
    setStatus(void 0);
  }, []);
  return { status, draft, resolveDraft, cancelDraft };
}
export {
  useDvBridge
};
