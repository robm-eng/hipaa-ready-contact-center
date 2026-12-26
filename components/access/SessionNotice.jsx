"use client";
import { useState } from "react";
import "./access.css";

function endTimeLabel(expiresAt) {
  const when = new Date(expiresAt);
  if (!Number.isFinite(when.getTime())) return "";
  return when.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

export default function SessionNotice({ expiresAt, onSignedOut }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const time = endTimeLabel(expiresAt);
  const text = time
    ? `Your sign-in ends at ${time}.`
    : "Your sign-in ends soon.";

  async function signOut() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/auth/sign-out", {
        method: "POST",
        headers: { "content-type": "application/json" },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.error || "Could not sign out. Try again.");
        return;
      }
      if (typeof onSignedOut === "function") onSignedOut(data);
    } catch {
      setError("Could not sign out. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="notice access-ending-notice" role="status">
      <span>
        {text} Finish any call and its notes before then.
      </span>
      <button type="button" onClick={signOut} disabled={busy}>
        {busy ? "Signing out..." : "Sign out"}
      </button>
      {error ? (
        <span className="access-error" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}
