import React from "react";
import { askName } from "../followup.js";
function AskButton({ ask, element, t, className }) {
  if (ask === void 0 || element.label.trim() === "") return null;
  return <button
    type="button"
    className={className === void 0 ? "dvui-ask" : "dvui-ask " + className}
    aria-label={askName(element, t)}
    onClick={() => {
      ask(element);
    }}
  >{t("Ask this")}</button>;
}
export {
  AskButton
};
