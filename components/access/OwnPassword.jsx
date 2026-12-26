"use client";
import { useEffect, useRef, useState } from "react";
import "./access.css";

const ENDED_CODES = new Set([
  "ACCESS_ENDED",
  "SIGNED_OUT",
  "SESSION_REVOKED",
  "SESSION_EXPIRED",
]);

// What the dialog should do with one reply from the change-password route.
// Only a real end of this session closes the workspace; a wrong current
// password stays in the dialog and leaves the workspace and any call alone.
export function ownPasswordReply(status, data) {
  const code = typeof data?.code === "string" ? data.code : "";
  const error =
    typeof data?.error === "string" && data.error.trim()
      ? data.error
      : "Could not change your password. Try again.";
  if (status === 401 && ENDED_CODES.has(code)) {
    return { ended: true, error, clearCurrent: false };
  }
  return { ended: false, error, clearCurrent: code === "INVALID_CREDENTIALS" };
}

export default function OwnPassword({ onClose, onSignedOut }) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [busy, setBusy] = useState(false);
  const dialogRef = useRef(null);
  const currentRef = useRef(null);
  const newRef = useRef(null);
  const confirmRef = useRef(null);

  useEffect(() => {
    currentRef.current?.focus();
  }, []);

  useEffect(() => {
    function onKeyDown(event) {
      if (event.key === "Escape") {
        if (busy) return;
        event.preventDefault();
        if (typeof onClose === "function") onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const root = dialogRef.current;
      if (!root) return;
      const items = Array.from(
        root.querySelectorAll(
          'input:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((item) => item.offsetParent !== null);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !root.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  async function submit(event) {
    event.preventDefault();
    setError("");
    if (!currentPassword) {
      setError("Enter your current password.");
      currentRef.current?.focus();
      return;
    }
    if (newPassword.length < 8) {
      setError("Password must be at least 8 characters.");
      newRef.current?.focus();
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("Passwords do not match.");
      confirmRef.current?.focus();
      return;
    }
    setBusy(true);
    try {
      const response = await fetch("/api/auth/change-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          current_password: currentPassword,
          new_password: newPassword,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const reply = ownPasswordReply(response.status, data);
        if (reply.ended && typeof onSignedOut === "function") {
          onSignedOut(data);
          return;
        }
        setError(reply.error);
        if (reply.clearCurrent) {
          setCurrentPassword("");
          currentRef.current?.focus();
        }
        return;
      }
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setSuccess("Password changed. Other devices were signed out.");
    } catch {
      setError("Could not change your password. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="access-dialog-layer">
      <section
        ref={dialogRef}
        className="access-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="own-password-title"
        aria-describedby={success ? undefined : "own-password-desc"}
      >
        <h2 id="own-password-title">Change password</h2>
        {success ? (
          <>
            <p className="access-status" role="status">
              {success}
            </p>
            <div className="line">
              <button
                className="primary"
                type="button"
                onClick={() => {
                  if (typeof onClose === "function") onClose();
                }}
              >
                Done
              </button>
            </div>
          </>
        ) : (
          <form className="field-rows access-dialog-form" onSubmit={submit} noValidate>
            <p id="own-password-desc" className="access-lede">
              Enter your current password, then choose a new one. Other devices
              will be signed out. Calls stay as they are.
            </p>
            <label>
              <span>Current password</span>
              <input
                ref={currentRef}
                name="current_password"
                type="password"
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
                autoComplete="current-password"
                required
                aria-invalid={error ? "true" : undefined}
                aria-describedby={error ? "own-password-error" : undefined}
              />
            </label>
            <label>
              <span>New password</span>
              <input
                ref={newRef}
                name="new_password"
                type="password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                autoComplete="new-password"
                required
                aria-invalid={error ? "true" : undefined}
                aria-describedby={
                  error ? "own-password-error own-password-hint" : "own-password-hint"
                }
              />
              <small id="own-password-hint">At least 8 characters.</small>
            </label>
            <label>
              <span>New password again</span>
              <input
                ref={confirmRef}
                name="confirm_password"
                type="password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                autoComplete="new-password"
                required
                aria-invalid={error ? "true" : undefined}
                aria-describedby={error ? "own-password-error" : undefined}
              />
            </label>
            {error ? (
              <p className="access-error" id="own-password-error" role="alert">
                {error}
              </p>
            ) : null}
            <div className="line">
              <button className="primary" type="submit" disabled={busy}>
                {busy ? "Saving..." : "Save password"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (typeof onClose === "function") onClose();
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}
