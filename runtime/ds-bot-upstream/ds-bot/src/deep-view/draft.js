function fillComposerDraft(input, actions, text, replace) {
  if (!actions || !input || input.phase !== "plain") return false;
  const draft = typeof input.draft === "string" ? input.draft : "";
  if (replace || draft.trim() === "") {
    if (typeof actions.setDraft !== "function") return false;
    actions.setDraft(text);
  } else {
    if (typeof actions.captureInsertion !== "function" || typeof actions.insertText !== "function") return false;
    const captured = actions.captureInsertion();
    const span = captured !== null && typeof captured === "object" ? { ...captured, start: draft.length, end: draft.length } : captured;
    if (!actions.insertText(`\n\n${text}`, span)) return false;
  }
  if (typeof actions.persistDraft === "function") actions.persistDraft();
  return true;
}
export {
  fillComposerDraft
};
