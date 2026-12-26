"use client";
import { useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import SignInScreen from "./SignInScreen";
import FirstAdminScreen from "./FirstAdminScreen";
import ChangePasswordScreen from "./ChangePasswordScreen";
import LockedScreen from "./LockedScreen";
import AccessEndedScreen from "./AccessEndedScreen";
import SessionNotice from "./SessionNotice";
import PeoplePanel from "./PeoplePanel";
import { SETUP_SECTIONS as SETUP_SECTION_LIST } from "../workspace/setup-sections.mjs";
import "../workspace/ui.css";
import "../workspace/workspace.css";
import "./access.css";

// Hidden preview for the access screens. ACCESS_PREVIEW=1 is required by the
// page, so these screens never show in the app until sign-in is switched over.

const SETUP_SECTIONS = SETUP_SECTION_LIST.map((item) => item.label);

const SCREENS = [
  ["sign-in", "Sign in"],
  ["first-admin", "First admin"],
  ["change-password", "Choose password"],
  ["locked", "Locked"],
  ["access-ended", "Access ended"],
  ["session-notice", "Ending soon"],
  ["people", "People"],
];

function SetupShell({ children }) {
  return (
    <div className="sheet">
      <main className="flush">
        <div className="page">
          <h1>Setup</h1>
          <div className="sided">
            <div className="sidelist" role="group" aria-label="Setup sections">
              {SETUP_SECTIONS.map((name) => (
                <button
                  key={name}
                  type="button"
                  aria-pressed={name === "People"}
                >
                  {name}
                </button>
              ))}
            </div>
            <div>{children}</div>
          </div>
        </div>
      </main>
    </div>
  );
}

export default function AccessPreview() {
  const params = useSearchParams();
  const requested = params.get("screen") || "people";
  const theme = params.get("theme") === "dark" ? "dark" : "light";
  const [screen, setScreen] = useState(SCREENS.some(([key]) => key === requested) ? requested : "people");
  const [notice, setNotice] = useState("");
  const expiresAt = useMemo(
    () => new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    [],
  );

  function handleSignedIn(data) {
    setNotice("");
    setScreen(data?.next === "change_password" ? "change-password" : "people");
  }

  function handleSignedOut(data) {
    if (data?.code === "ACCESS_ENDED") {
      setScreen("access-ended");
      return;
    }
    setNotice(data?.error || "");
    setScreen("sign-in");
  }

  function handleEnded(data) {
    if (data?.code === "ACCESS_ENDED") {
      setScreen("access-ended");
      return;
    }
    setNotice(data?.error || "");
    setScreen("sign-in");
  }

  let body;
  if (screen === "sign-in") {
    body = (
      <SignInScreen
        theme={theme}
        notice={notice}
        onSignedIn={handleSignedIn}
        onFirstAdmin={() => setScreen("first-admin")}
      />
    );
  } else if (screen === "first-admin") {
    body = (
      <FirstAdminScreen
        theme={theme}
        onCreated={() => setScreen("people")}
        onShowSignIn={() => setScreen("sign-in")}
      />
    );
  } else if (screen === "change-password") {
    body = (
      <ChangePasswordScreen
        theme={theme}
        onChanged={() => setScreen("people")}
      />
    );
  } else if (screen === "locked") {
    body = (
      <LockedScreen
        theme={theme}
        onUnlocked={() => setScreen("people")}
        onEnded={handleEnded}
      />
    );
  } else if (screen === "access-ended") {
    body = (
      <AccessEndedScreen
        theme={theme}
        onSignIn={() => {
          setNotice("");
          setScreen("sign-in");
        }}
      />
    );
  } else if (screen === "session-notice") {
    body = (
      <div className="sheet">
        <main className="flush">
          <SessionNotice
            expiresAt={expiresAt}
            onSignedOut={() => setScreen("sign-in")}
          />
          <div className="page">
            <h1>Setup</h1>
            <div className="sided">
              <div className="sidelist" role="group" aria-label="Setup sections">
                {SETUP_SECTIONS.map((name) => (
                  <button
                    key={name}
                    type="button"
                    aria-pressed={name === "People"}
                  >
                    {name}
                  </button>
                ))}
              </div>
              <div>
                <section className="section">
                  <div className="between section-head">
                    <h2>People</h2>
                  </div>
                  <p className="quiet">
                    Preview of the ending-soon notice above the work area.
                  </p>
                </section>
              </div>
            </div>
          </div>
        </main>
      </div>
    );
  } else {
    body = (
      <SetupShell>
        <PeoplePanel onSignedOut={handleSignedOut} />
      </SetupShell>
    );
  }

  return (
    <div className="cc access-preview" data-theme={theme}>
      {body}
    </div>
  );
}
