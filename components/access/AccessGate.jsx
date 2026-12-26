"use client";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import Workspace from "../workspace/Workspace";
import SignInScreen from "./SignInScreen";
import FirstAdminScreen from "./FirstAdminScreen";
import ChangePasswordScreen from "./ChangePasswordScreen";
import LockedScreen from "./LockedScreen";
import AccessEndedScreen from "./AccessEndedScreen";
import CheckFailedScreen from "./CheckFailedScreen";
import {
  ACCESS_CHANGED_EVENT,
  ACTIVITY_CHANNEL,
  LOCK_CHECK_MS,
  createAccessGate,
} from "../../lib/access-gate.mjs";
import "./access.css";

function tellTabs(message) {
  try {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(ACTIVITY_CHANNEL);
    channel.postMessage(message);
    channel.close();
  } catch {}
}

// Sign-in gate around the workspace. app/page.jsx only mounts this when
// CC_PERSON_LOGIN=1; with the switch off the workspace renders as before.
// The clock and screen decisions live in createAccessGate; this file draws.
export default function AccessGate() {
  const [gate] = useState(() => createAccessGate());
  const [theme, setTheme] = useState("light");
  const [, redraw] = useReducer((n) => n + 1, 0);
  const alive = useRef(true);
  const view = gate.view();

  useEffect(() => {
    const read = () => {
      try {
        const stored = localStorage.getItem("cc-theme");
        if (stored === "dark" || stored === "light" || stored === "system") setTheme(stored);
      } catch {}
    };
    read();
    const onStorage = (event) => {
      if (event.key === "cc-theme") read();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const check = useCallback(
    async (kind) => {
      let status = 0;
      let data = null;
      try {
        const response = await fetch(
          kind === "touch" ? "/api/auth/me?touch=1" : "/api/auth/me",
          { cache: "no-store" },
        );
        status = response.status;
        try {
          data = await response.json();
        } catch {
          data = null;
        }
      } catch {}
      if (!alive.current) return;
      const next = gate.answer(status, data, Date.now());
      redraw();
      if (next?.check) void check(next.check);
    },
    [gate],
  );

  const act = useCallback(
    (action, sync = false) => {
      if (action?.broadcast) tellTabs(action.broadcast);
      if (sync) redraw();
      if (action?.check) void check(action.check);
    },
    [check],
  );

  useEffect(() => {
    alive.current = true;
    act(gate.start());
    return () => {
      alive.current = false;
    };
  }, [gate, act]);

  useEffect(() => {
    if (!view.channel) return;
    let tab = null;
    try {
      if (typeof BroadcastChannel !== "undefined") {
        tab = new BroadcastChannel(ACTIVITY_CHANNEL);
        tab.onmessage = (event) => act(gate.message(event?.data, Date.now()));
      }
    } catch {
      tab = null;
    }
    if (view.channel === "unlocked") {
      return () => {
        try {
          tab?.close();
        } catch {}
      };
    }
    const onActivity = () => act(gate.activity(Date.now()));
    const onVisible = () => {
      if (document.visibilityState === "visible") act(gate.visible(Date.now()));
    };
    const onAccessChanged = () => act(gate.refresh(Date.now()));
    window.addEventListener("pointerdown", onActivity, true);
    window.addEventListener("keydown", onActivity, true);
    window.addEventListener(ACCESS_CHANGED_EVENT, onAccessChanged);
    document.addEventListener("visibilitychange", onVisible);
    const timer = setInterval(() => act(gate.tick(Date.now())), LOCK_CHECK_MS);
    return () => {
      window.removeEventListener("pointerdown", onActivity, true);
      window.removeEventListener("keydown", onActivity, true);
      window.removeEventListener(ACCESS_CHANGED_EVENT, onAccessChanged);
      document.removeEventListener("visibilitychange", onVisible);
      clearInterval(timer);
      try {
        tab?.close();
      } catch {}
    };
  }, [view.channel, gate, act]);

  async function signOut() {
    try {
      await fetch("/api/auth/sign-out", {
        method: "POST",
        headers: { "content-type": "application/json" },
        cache: "no-store",
      });
    } catch {}
    act(gate.sessionSignedOut(), true);
  }

  const onLiveCall = useCallback(
    (value) => act(gate.setLiveCall(value, Date.now())),
    [act, gate],
  );
  const signedIn = (data) => act(gate.signIn(data, Date.now()), true);
  const ended = (data) => act(gate.ended(data), true);
  const access = {
    person: view.person,
    permissions: view.permissions,
    role_name: view.role_name,
    expiresAt: view.expiresAt,
    endingSoon: view.endingSoon,
    finishing: view.finishing,
    signOut,
    onSessionSignedOut: () => act(gate.sessionSignedOut(), true),
    onSignedOut: ended,
    onEnded: ended,
    onLiveCall,
  };

  if (view.screen === "loading")
    return (
      <main className="cc splash" data-theme={theme}>
        <div className="splash-rail">
          <strong>Contact Center</strong>
        </div>
        <div className="splash-body">
          <div className="splash-form">
            <p role="status">Loading your workspace…</p>
          </div>
        </div>
      </main>
    );
  if (view.screen === "sign-in")
    return (
      <SignInScreen theme={theme} notice={view.notice} onSignedIn={signedIn}
        onFirstAdmin={() => act(gate.showFirstAdmin(), true)} />
    );
  if (view.screen === "first-admin")
    return (
      <FirstAdminScreen theme={theme} onCreated={signedIn}
        onShowSignIn={() => act(gate.showSignIn(), true)} />
    );
  if (view.screen === "change-password")
    return <ChangePasswordScreen theme={theme} onChanged={(data) => act(gate.changed(data, Date.now()), true)} />;
  if (view.screen === "locked")
    return <LockedScreen theme={theme} onUnlocked={(data) => act(gate.unlocked(data, Date.now()), true)} onEnded={ended} />;
  if (view.screen === "ended")
    return <AccessEndedScreen theme={theme} onSignIn={() => act(gate.showSignIn(), true)} />;
  if (view.screen === "check-failed")
    return <CheckFailedScreen onRetry={() => act(gate.retry(Date.now()))} />;
  return <Workspace access={access} />;
}
