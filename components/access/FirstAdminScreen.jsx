"use client";
import { useEffect, useRef, useState } from "react";
import Splash from "./Splash";

export default function FirstAdminScreen({
  theme = "light",
  onCreated,
  onShowSignIn,
}) {
  const [setupPassword, setSetupPassword] = useState("");
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [lines, setLines] = useState([]);
  const [takesCalls, setTakesCalls] = useState(false);
  const [lineIds, setLineIds] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState(false);
  const setupRef = useRef(null);
  const usernameRef = useRef(null);
  const nameRef = useRef(null);
  const passwordRef = useRef(null);

  useEffect(() => {
    let current = true;
    fetch("/api/auth/bootstrap")
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (!current || !data) return;
        if (data.needs_first_admin === false) setClosed(true);
        if (Array.isArray(data.lines)) setLines(data.lines);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, []);

  async function submit(event) {
    event.preventDefault();
    setError("");
    const setup = setupPassword;
    const name = username.trim().toLowerCase();
    const display = displayName.trim();
    if (!setup) {
      setError("Enter the shared password.");
      setupRef.current?.focus();
      return;
    }
    if (!name) {
      setError("Enter a username.");
      usernameRef.current?.focus();
      return;
    }
    if (!display) {
      setError("Enter a display name.");
      nameRef.current?.focus();
      return;
    }
    if (password.length < 8) {
      setError("Password must be at least 8 characters.");
      passwordRef.current?.focus();
      return;
    }
    if (takesCalls && lineIds.length === 0) {
      setError("Choose at least one line.");
      return;
    }
    setBusy(true);
    try {
      const response = await fetch("/api/auth/first-admin", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          setup_password: setup,
          username: name,
          display_name: display,
          password,
          takes_calls: takesCalls,
          ...(takesCalls ? { line_ids: lineIds } : {}),
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.error || "Could not save. Try again.");
        return;
      }
      try {
        if (typeof window !== "undefined") window.location.hash = "setup";
      } catch {}
      if (typeof onCreated === "function") onCreated(data);
    } catch {
      setError("Could not save. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (closed) {
    return (
      <Splash title="First admin" theme={theme}>
        <p className="access-notice" role="status">
          An admin already exists. Sign in instead.
        </p>
        {typeof onShowSignIn === "function" ? (
          <div className="line">
            <button className="primary" type="button" onClick={onShowSignIn}>
              Go to sign in
            </button>
          </div>
        ) : null}
      </Splash>
    );
  }

  return (
    <Splash title="First admin" theme={theme}>
      <p className="access-lede">
        There is no admin yet. Enter the shared password, then choose the first
        admin&apos;s username and password. Nothing is pre-made.
      </p>
      <form className="field-rows access-form" onSubmit={submit} noValidate>
        <label>
          <span>Shared password</span>
          <input
            ref={setupRef}
            name="setup_password"
            type="password"
            value={setupPassword}
            onChange={(event) => setSetupPassword(event.target.value)}
            autoComplete="current-password"
            autoFocus
            required
            aria-invalid={error ? "true" : undefined}
            aria-describedby={error ? "access-first-admin-error" : undefined}
          />
        </label>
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
            required
            aria-invalid={error ? "true" : undefined}
            aria-describedby={error ? "access-first-admin-error" : undefined}
          />
        </label>
        <label>
          <span>Display name</span>
          <input
            ref={nameRef}
            name="display_name"
            type="text"
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            autoComplete="name"
            required
            aria-invalid={error ? "true" : undefined}
            aria-describedby={error ? "access-first-admin-error" : undefined}
          />
        </label>
        <label>
          <span>Your password</span>
          <input
            ref={passwordRef}
            name="password"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="new-password"
            required
            aria-invalid={error ? "true" : undefined}
            aria-describedby={
              error ? "access-first-admin-error access-password-hint" : "access-password-hint"
            }
          />
          <small id="access-password-hint">At least 8 characters.</small>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={takesCalls}
            onChange={(event) => {
              const checked = event.target.checked;
              setTakesCalls(checked);
              if (!checked) setLineIds([]);
            }}
          />
          <span>Also takes calls</span>
        </label>
        {takesCalls ? (
          <fieldset className="access-lines">
            <legend>Lines</legend>
            <div className="access-lines-choices">
              {lines.length === 0 ? (
                <span className="quiet">No lines yet.</span>
              ) : (
                lines.map((line) => (
                  <label className="check" key={line.id}>
                    <input
                      type="checkbox"
                      checked={lineIds.includes(line.id)}
                      onChange={() =>
                        setLineIds((current) =>
                          current.includes(line.id)
                            ? current.filter((id) => id !== line.id)
                            : [...current, line.id],
                        )
                      }
                    />
                    {line.name}
                  </label>
                ))
              )}
            </div>
          </fieldset>
        ) : null}
        {error ? (
          <p className="access-error" id="access-first-admin-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="line">
          <button className="primary" type="submit" disabled={busy}>
            {busy ? "Creating..." : "Create first admin"}
          </button>
        </div>
      </form>
    </Splash>
  );
}
