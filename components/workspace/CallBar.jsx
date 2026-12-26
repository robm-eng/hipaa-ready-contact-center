import { useCallback, useEffect, useRef, useState } from "react";
import { Icon, Timer } from "./Kit";
import { createLocalHold } from "../../lib/softphone-client/local-hold.mjs";
import { sharedTicker } from "../../lib/softphone-client/ticker.mjs";
import { BAR_BUTTONS, buttonLabel, describeBar } from "./bar.mjs";
import { RecordingStatus } from "./Recording";
import { useBandFit } from "./band-fit.mjs";

const BUTTON_SPEC = new Map(BAR_BUTTONS.map((row) => [row.name, row]));

function mmss(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return String(Math.floor(sec / 60)).padStart(2, "0") + ":" + String(sec % 60).padStart(2, "0");
}

function CallStrip({ track }) {
  const [, tick] = useState(0);
  const live = Boolean(track.waitingLive || track.talkingLive);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [live]);
  const extra = live ? Math.max(0, Date.now() - (track.baseMs ?? Date.now())) : 0;
  const waitedMs = (track.waitedMs ?? 0) + (track.waitingLive ? extra : 0);
  const talkingMs = (track.talkingMs ?? 0) + (track.talkingLive ? extra : 0);
  const total = waitedMs + talkingMs;
  const waitedPct = total > 0 ? (waitedMs / total) * 100 : 0;
  return (
    <>
      <div className="call-strip" aria-hidden="true">
        <span className="strip-waited" style={{ width: waitedPct + "%" }} />
        <span className="strip-talking" style={{ width: 100 - waitedPct + "%" }} />
      </div>
      <span className="sr-only">
        Waited {mmss(waitedMs)}, talking {mmss(talkingMs)}
      </span>
    </>
  );
}

export function Keys({ add, mode = "tones", onDelete }) {
  if (mode === "dial") {
    const keys = [
      ["1", ""],
      ["2", "ABC"],
      ["3", "DEF"],
      ["4", "GHI"],
      ["5", "JKL"],
      ["6", "MNO"],
      ["7", "PQRS"],
      ["8", "TUV"],
      ["9", "WXYZ"],
      ["+", "", "Plus"],
      ["0", ""],
      ["delete", "", "Delete"],
    ];
    return (
      <div className="keys dial-keys" role="group" aria-label="Dialpad">
        {keys.map(([key, letters, label]) =>
          key === "delete" ? (
            <button
              key={key}
              type="button"
              aria-label={label}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onDelete?.()}
            >
              <span className="dial-delete" aria-hidden="true">
                ⌫
              </span>
            </button>
          ) : (
            <button
              key={key}
              type="button"
              aria-label={label || (letters ? `${key} ${letters}` : key)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => add(key)}
            >
              <span className="dial-digit" aria-hidden="true">
                {key}
              </span>{" "}
              {letters ? (
                <span className="dial-letters" aria-hidden="true">
                  {letters}
                </span>
              ) : null}
            </button>
          ),
        )}
      </div>
    );
  }
  return (
    <div className="keys" role="group" aria-label="Keypad tones">
      {Array.from("123456789*0#").map((x) => (
        <button key={x} type="button" onClick={() => add(x)}>
          {x}
        </button>
      ))}
    </div>
  );
}

function Keypad({ send }) {
  const [typed, write] = useState("");
  const [error, setError] = useState("");
  const pending = useRef("");
  const sending = useRef(false);
  async function flush() {
    if (sending.current) return;
    sending.current = true;
    try {
      while (pending.current) {
        const digits = pending.current;
        pending.current = "";
        const ok =
          typeof send === "function" ? await send("dtmf", { digits }) : false;
        if (ok === false || ok?.ok === false) {
          pending.current = "";
          setError("Digits could not be sent.");
          return;
        }
      }
    } catch {
      pending.current = "";
      setError("Digits could not be sent.");
    } finally {
      sending.current = false;
    }
  }
  const add = (digit) => {
    write((shown) => (shown + digit).slice(-40));
    setError("");
    pending.current += digit;
    void flush();
  };
  return (
    <div className="tones">
      <Keys add={add} />
      <div className="tones-send">
        <span>
          Typed{" "}
          <output aria-label="Digits typed" aria-live="polite">
            {typed || "None"}
          </output>
          {error ? (
            <span className="tones-error" role="alert">
              {error}
            </span>
          ) : null}
        </span>
        <small>Digits go out as you press them.</small>
      </div>
    </div>
  );
}

// One drawing routine for every bar: live, idle and transfer screens only
// describe what the bar shows, and every button comes from the BAR_BUTTONS table.
function BarView(props) {
  const {
    bar,
    facts,
    panel = null,
    transferButtonRef = null,
    muted: mutedProp = false,
    held: heldProp = false,
    onToggleMute,
    onToggleHold,
    onPanel,
    onAction,
    onEvent,
    send = null,
    disabled = false,
    recordingStatus = null,
    children,
  } = props;
  const bandRef = useRef(null);
  useBandFit(bandRef);
  if (bar.kind === "idle") {
    return (
      <section
        className={"callbar idle" + (bar.hero ? " hero" : "")}
        aria-label="Call"
      >
        <div className="bar-row">
          <strong className={"state " + bar.stateTone}>{bar.state}</strong>
          <span>{bar.text}</span>
          {bar.link && <a href={bar.link.href}>{bar.link.label}</a>}
          {bar.today?.length > 0 && (
            <dl className="bar-today">
              {bar.today.map((item) => (
                <div key={item.label}>
                  <dt>{item.label}</dt>
                  <dd>{item.value}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      </section>
    );
  }
  const who = bar.who || { name: "", sub: "" };
  const panelName = ["keys", "transfer", "outside"].includes(panel)
    ? panel
    : "";
  const isMuted = bar.kind === "live" ? Boolean(bar.muted) : Boolean(mutedProp);
  const isHeld = Boolean(heldProp);
  const fire = (event) => {
    if (typeof onEvent === "function") return onEvent(event);
    if (event === "toggle_mute") return onToggleMute?.();
    if (event === "toggle_hold") return onToggleHold?.();
    if (event === "toggle_keys") {
      return onPanel?.(panelName === "keys" ? null : "keys");
    }
    if (event === "toggle_transfer") {
      return onPanel?.(
        panelName === "transfer" || panelName === "outside"
          ? null
          : "transfer",
      );
    }
    return onAction?.({ type: event });
  };
  const factList = facts ?? bar.facts ?? [];
  const buttons = bar.buttons.map((button) => {
    const spec = BUTTON_SPEC.get(button.name);
    let pressed = button.pressed;
    if (spec?.pressed) {
      if (button.name === "mute") pressed = isMuted;
      else if (button.name === "hold") pressed = isHeld;
      else pressed = Boolean(button.pressed);
    }
    let expanded = button.expanded;
    if (bar.kind === "transfer") {
      if (button.name === "keypad") expanded = panelName === "keys";
      if (button.name === "transfer") {
        expanded = panelName === "transfer" || panelName === "outside";
      }
    }
    const label = buttonLabel(button, pressed);
    const attrs = {};
    if (bar.kind === "transfer") attrs.type = "button";
    if (button.className) attrs.className = button.className;
    if (typeof pressed === "boolean") attrs["aria-pressed"] = pressed;
    if (typeof button.busy === "boolean") attrs["aria-busy"] = button.busy;
    if (button.shortcut) attrs["aria-keyshortcuts"] = button.shortcut;
    if (typeof expanded === "boolean") attrs["aria-expanded"] = expanded;
    if (button.disabled) attrs.disabled = true;
    attrs.onClick = () => fire(button.event);
    return (
      <button
        key={button.name}
        {...attrs}
        ref={button.name === "transfer" ? transferButtonRef : undefined}
      >
        {button.icon && <Icon name={button.icon} />}
        {label}
      </button>
    );
  });
  const stateBlock = (
    <div className="bar-state">
      <span role="status">
        {bar.state}
        {isMuted ? ", muted" : ""}
      </span>
      {bar.timer?.label != null && (
        <span className="sr-only">{bar.timer.label}</span>
      )}
      {bar.timer && (
        <Timer
          start={bar.timer.start}
          end={bar.timer.end || undefined}
        />
      )}
    </div>
  );
  const actionsBlock = (
    <div className="bar-actions">
      {buttons}
      {recordingStatus}
      {bar.error && (
        <span className="call-error" role="alert">
          {bar.error}
        </span>
      )}
      {bar.link && <a href={bar.link.href}>{bar.link.label}</a>}
    </div>
  );
  const big = Boolean(bar.big && who.name);
  return (
    <section
      className={"callbar " + bar.tone + (bar.hero ? " hero" : "")}
      aria-label="Call"
    >
      {big ? (
        <>
          <div className="call-band" ref={bandRef}>
            {stateBlock}
            <div className="bar-big">
              <h2>{who.name}</h2>
              {bar.reason && <p className="bar-reason">{bar.reason}</p>}
              {bar.hint && <p className="bar-hint">{bar.hint}</p>}
              {props.staffNote || null}
            </div>
            <dl className="bar-facts">
              {factList.map((item) => (
                <div key={item.label}>
                  <dt>{item.label}</dt>
                  <dd>{item.value}</dd>
                </div>
              ))}
            </dl>
            {actionsBlock}
          </div>
          {bar.track && <CallStrip track={bar.track} />}
        </>
      ) : (
        <div className="bar-row">
          {stateBlock}
          {bar.showWho && who.name && (
            <div className="bar-who">
              <strong>{who.name}</strong>
              <span>{who.sub}</span>
            </div>
          )}
          {bar.hint && <span className="bar-hint">{bar.hint}</span>}
          {props.staffNote || null}
          {actionsBlock}
        </div>
      )}
      {panelName && (
        <div
          className={"bar-panel " + (panelName === "keys" ? "keys" : "transfer")}
          onKeyDown={(e) => {
            if (e.key === "Escape") onPanel?.(null);
          }}
        >
          {panelName === "keys" ? (
            <Keypad send={send} />
          ) : (
            children
          )}
        </div>
      )}
    </section>
  );
}

// The one place a call is controlled. It stays on every page and its color
// follows the call, like the busy light on a desk phone.
export default function CallBar(props) {
  if (props.bar) return BarView(props);
  const { d, page, onTransfer, staffNote } = props;
  return d.stage ? (
    <Active
      key={d.stage.id}
      d={d}
      page={page}
      onTransfer={onTransfer}
      staffNote={staffNote}
    />
  ) : (
    BarView({ bar: describeBar({ kind: "idle", d, page }), page })
  );
}

function Active({ d, page, onTransfer, staffNote }) {
  const { stage: c, call, wrap, agent, s, reason, post, disabled, live, phone, softphoneOn } = d;
  const [tool, set] = useState("");
  const [heldFlip, setHeldFlip] = useState(null);
  const serverHeld = c.state === "held";
  const holdPending = call?.control_state?.hold === "pending";
  useEffect(() => {
    setHeldFlip(null);
  }, [serverHeld, c.control_state?.hold]);
  const held = softphoneOn ? (heldFlip ?? serverHeld) : serverHeld;
  const holdBusy = softphoneOn ? heldFlip !== null : holdPending;
  // Local hold silences this browser the moment Hold is pressed, then waits
  // for both the server and the relay before sound comes back on Resume.
  const holdCtl = useRef(null);
  if (!holdCtl.current) holdCtl.current = createLocalHold();
  const appliedHold = useRef(false);
  const holdTimer = useRef(null);
  const phoneRef = useRef(phone);
  phoneRef.current = phone;
  const softRef = useRef(softphoneOn);
  softRef.current = softphoneOn;
  const applyHold = useCallback(() => {
    const ctl = holdCtl.current;
    if (!ctl) return;
    if (holdTimer.current != null) {
      try {
        sharedTicker().clearTimeout(holdTimer.current);
      } catch {}
      holdTimer.current = null;
    }
    if (ctl.waiting) {
      const started = Number.isFinite(ctl.waitStartedAt)
        ? ctl.waitStartedAt
        : Date.now();
      const wait = Math.max(0, 5000 - (Date.now() - started)) + 10;
      holdTimer.current = sharedTicker().setTimeout(() => {
        holdTimer.current = null;
        ctl.expire(Date.now());
        applyHold();
      }, wait);
    }
    const want = Boolean(ctl.localHold);
    if (appliedHold.current !== want) {
      appliedHold.current = want;
      if (softRef.current) {
        try {
          phoneRef.current?.setLocalHold?.(want);
        } catch {}
      }
    }
  }, []);
  useEffect(() => {
    const ctl = holdCtl.current;
    if (!ctl) return;
    if (!softphoneOn) {
      ctl.reset();
      applyHold();
      return;
    }
    ctl.setServer(c.state === "held", c.state === "bridged", Date.now());
    applyHold();
  }, [softphoneOn, c.state, applyHold]);
  useEffect(() => {
    const ctl = holdCtl.current;
    if (!ctl) return;
    ctl.setRelayMode(phone?.relayState?.mode ?? "none", Date.now());
    applyHold();
  }, [softphoneOn, phone?.relayState?.mode, applyHold]);
  const holdFailure = agent?.softphone_notice?.code === "hold_failed" ||
    agent?.softphone_notice?.code === "unhold_failed";
  useEffect(() => {
    const ctl = holdCtl.current;
    if (!ctl || !softphoneOn || !holdFailure) return;
    // The saved Hold/Resume failed for good and the server restored the call.
    // Lift or keep local hold to match at once, even if relay state is stale.
    ctl.holdRequestFailed();
    applyHold();
  }, [softphoneOn, holdFailure, agent?.softphone_notice?.at, applyHold]);
  useEffect(() => {
    if (!softphoneOn) return;
    const status = phone?.status;
    const inactive =
      status === "other-tab" || (status === "ready" && !phone?.callId);
    if (!inactive) return;
    holdCtl.current?.reset();
    applyHold();
  }, [softphoneOn, phone?.status, phone?.callId, applyHold]);
  useEffect(
    () => () => {
      if (holdTimer.current != null) {
        try {
          sharedTicker().clearTimeout(holdTimer.current);
        } catch {}
        holdTimer.current = null;
      }
      holdCtl.current?.reset();
      if (appliedHold.current) {
        appliedHold.current = false;
        try {
          phoneRef.current?.setLocalHold?.(false);
        } catch {}
      }
    },
    [],
  );
  useEffect(() => {
    if (!tool) return;
    function onKeyDown(e) {
      if (e.key === "Escape") set("");
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [tool]);
  const send = (action, extra = {}) =>
    post(
      "calls/" + encodeURIComponent(c.id),
      { action, ...extra },
      "Updating call",
    );
  const respond = (action, title) =>
    post("calls", { action, agentId: agent.id, callId: c.id }, title);
  const toggle = (name) => set(tool === name ? "" : name);
  async function answer() {
    if (softphoneOn && phone) {
      if (phone.callId !== c.id) {
        const ok = await phone.connect(c.id);
        if (!ok) return;
      }
    }
    if ((await respond("answer", "Answering")) && page !== "work")
      location.hash = "work";
  }
  async function toggleHold() {
    if (softphoneOn) {
      const next = !serverHeld;
      setHeldFlip(next);
      if (next) {
        holdCtl.current?.pressHold();
        applyHold();
      }
      const ok = await send(next ? "hold" : "unhold");
      if (!ok) {
        holdCtl.current?.holdRequestFailed();
        applyHold();
        setHeldFlip(null);
      }
    } else {
      send(serverHeld ? "unhold" : "hold");
    }
  }
  const onEvent = (event) => {
    if (event === "answer") return answer();
    if (event === "decline") return respond("decline", "Declining");
    if (event === "toggle_mute") {
      return softphoneOn
        ? phone?.setMuted(!phone?.muted)
        : send(call.muted ? "unmute" : "mute");
    }
    if (event === "toggle_hold") return toggleHold();
    if (event === "toggle_keys") return toggle("keys");
    if (event === "toggle_transfer") return onTransfer?.();
    if (event === "hang_up") {
      if (softphoneOn && phone?.callId === c.id) phone.disconnect();
      send("hangup");
    }
  };
  const bar = describeBar({
    kind: "live",
    d,
    page,
    held,
    holdBusy,
    tool,
  });
  const connected = ["held", "bridged"].includes(c.state);
  const panel =
    call && connected && tool && (!softphoneOn || tool === "keys")
      ? tool
      : null;
  return BarView({
    bar,
    muted: Boolean(bar.muted),
    held,
    panel,
    send,
    disabled,
    onEvent,
    onPanel: (next) => set(next || ""),
    staffNote,
    recordingStatus: c.recording ? (
      <RecordingStatus d={d} call={c} />
    ) : null,
  });
}
