"use client";
import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";

// Dialogs are the only raised surface in the app. They mount under the app
// root so container queries and scrollers on the page cannot clip them.
export function Portal({ children }) {
  if (typeof document === "undefined") return children;
  const host = document.querySelector(".cc") || document.body;
  return createPortal(children, host);
}

export default function Dialog({ title, children, actions, onClose }) {
  const titleId = useId();
  const boxRef = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const prior = typeof document !== "undefined" ? document.activeElement : null;
    const box = boxRef.current;
    const focusable = box?.querySelector("button:not(:disabled), select, input, textarea");
    focusable?.focus?.();
    function onKeyDown(event) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeRef.current?.();
      }
      if (event.key !== "Tab" || !box) return;
      const items = [...box.querySelectorAll("button:not(:disabled), select, input, textarea, a[href]")];
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      try {
        prior?.focus?.();
      } catch {}
    };
  }, []);

  return (
    <div
      className="menu-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose?.();
      }}
    >
      <div
        className="menu-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={boxRef}
      >
        <div className="between section-head">
          <h2 id={titleId} className="menu-dialog-title">
            {title}
          </h2>
        </div>
        {children}
        <div className="line menu-dialog-actions">{actions}</div>
      </div>
    </div>
  );
}
