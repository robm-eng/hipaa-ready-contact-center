"use client";
import { useRef, useState } from "react";
import Splash from "./Splash";

export default function LockedScreen({ theme = "light", onUnlocked, onEnded }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const passwordRef = useRef(null);

  async function submit(event) {
    event.preventDefault();
    setError("");
    if (!password) {
      setError("Enter your password.");
      passwordRef.current?.focus();
      return;
    }
    setBusy(true);
    try {
      const response = await fetch("/api/auth/unlock", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.error || "Could not unlock. Try again.");
        if (
          typeof onEnded === "function" &&
          ["SESSION_REVOKED", "ACCESS_ENDED", "SESSION_EXPIRED", "SIGNED_OUT"].includes(data.code)
        ) {
          onEnded(data);
        }
        return;
      }
      setPassword("");
      if (typeof onUnlocked === "function") onUnlocked(data);
    } catch {
      setError("Could not unlock. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Splash title="Locked" theme={theme}>
      <p className="access-lede">Enter your password to unlock.</p>
      <form className="field-rows access-form" onSubmit={submit} noValidate>
        <label>
          <span>Password</span>
          <input
            ref={passwordRef}
            name="password"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="current-password"
            autoFocus
            required
            aria-invalid={error ? "true" : undefined}
            aria-describedby={error ? "access-lock-error" : undefined}
          />
        </label>
        {error ? (
          <p className="access-error" id="access-lock-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="line">
          <button className="primary" type="submit" disabled={busy}>
            {busy ? "Unlocking..." : "Unlock"}
          </button>
        </div>
      </form>
    </Splash>
  );
}
