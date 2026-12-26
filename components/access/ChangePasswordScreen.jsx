"use client";
import { useRef, useState } from "react";
import Splash from "./Splash";

export default function ChangePasswordScreen({
  theme = "light",
  onChanged,
}) {
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const newRef = useRef(null);
  const confirmRef = useRef(null);

  async function submit(event) {
    event.preventDefault();
    setError("");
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
        body: JSON.stringify({ new_password: newPassword }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.error || "Could not save. Try again.");
        return;
      }
      if (typeof onChanged === "function") onChanged(data);
    } catch {
      setError("Could not save. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Splash title="Choose your password" theme={theme}>
      <p className="access-lede">
        Your first sign-in uses a temporary password. Choose your own password
        to continue.
      </p>
      <form className="field-rows access-form" onSubmit={submit} noValidate>
        <label>
          <span>New password</span>
          <input
            ref={newRef}
            name="new_password"
            type="password"
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
            autoComplete="new-password"
            autoFocus
            required
            aria-invalid={error ? "true" : undefined}
            aria-describedby={
              error ? "access-change-error access-password-hint" : "access-password-hint"
            }
          />
          <small id="access-password-hint">At least 8 characters.</small>
        </label>
        <label>
          <span>Confirm password</span>
          <input
            ref={confirmRef}
            name="confirm_password"
            type="password"
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(event.target.value)}
            autoComplete="new-password"
            required
            aria-invalid={error ? "true" : undefined}
            aria-describedby={error ? "access-change-error" : undefined}
          />
        </label>
        {error ? (
          <p className="access-error" id="access-change-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="line">
          <button className="primary" type="submit" disabled={busy}>
            {busy ? "Saving..." : "Save password"}
          </button>
        </div>
      </form>
    </Splash>
  );
}
