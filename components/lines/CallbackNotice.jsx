"use client";
import { callbackCloseEvent } from "./events.mjs";

export default function CallbackNotice({ notice, onEvent, disabled = false, allowed }) {
  if (!notice) return null;
  const mayWork = allowed?.("callbacksWork") !== false;
  return (
    <div className="notice" role="status">
      {notice.text}
      {mayWork && (
        <button
          type="button"
          disabled={disabled}
          onClick={() => onEvent(callbackCloseEvent(notice.callbackId, "closed"))}
        >
          {notice.actionLabel}
        </button>
      )}
    </div>
  );
}
