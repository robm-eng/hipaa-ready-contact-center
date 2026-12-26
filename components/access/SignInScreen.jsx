"use client";
import { useEffect, useRef, useState } from "react";
import Splash from "./Splash";

export default function SignInScreen({
  theme = "light",
  notice = "",
  onSignedIn,
  onFirstAdmin,
}) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [needsFirstAdmin, setNeedsFirstAdmin] = useState(false);
  const usernameRef = useRef(null);
  const passwordRef = useRef(null);

  useEffect(() => {
    let current = true;
    fetch("/api/auth/bootstrap")
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (current && data) setNeedsFirstAdmin(Boolean(data.needs_first_admin));
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, []);

  async function submit(event) {
    event.preventDefault();
    setError("");
    const name = username.trim();
    if (!name || !password) {
      setError("Enter your username and password.");
      if (!name) usernameRef.current?.focus();
      else passwordRef.current?.focus();
      return;
    }
    setBusy(true);
    try {
      const response = await fetch("/api/auth/sign-in", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: name, password }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.error || "Could not sign in. Try again.");
        return;
      }
      if (typeof onSignedIn === "function") onSignedIn(data);
    } catch {
      setError("Could not sign in. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Splash title="Sign in" theme={theme}>
      {notice ? (
        <p className="access-notice" role="status">
          {notice}
        </p>
      ) : null}
      <form className="field-rows access-form" onSubmit={submit} noValidate>
        <label>
          <span>Username</span>
          <input
            ref={usernameRef}
            name="username"
            type="text"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            autoFocus
            required
            aria-invalid={error ? "true" : undefined}
            aria-describedby={error ? "access-signin-error" : undefined}
          />
        </label>
        <label>
          <span>Password</span>
          <input
            ref={passwordRef}
            name="password"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="current-password"
            required
            aria-invalid={error ? "true" : undefined}
            aria-describedby={error ? "access-signin-error" : undefined}
          />
        </label>
        {error ? (
          <p className="access-error" id="access-signin-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="line">
          <button className="primary" type="submit" disabled={busy}>
            {busy ? "Signing in..." : "Sign in"}
          </button>
        </div>
      </form>
      {needsFirstAdmin && typeof onFirstAdmin === "function" ? (
        <p className="access-hint">
          No admin exists yet.{" "}
          <button type="button" className="text" onClick={onFirstAdmin}>
            Set up the first admin
          </button>
        </p>
      ) : null}
    </Splash>
  );
}
