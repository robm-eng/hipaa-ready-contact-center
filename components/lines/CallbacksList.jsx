"use client";
import { useState } from "react";
import { Box } from "../workspace/Kit";
import { NumberBox } from "../workspace/Interaction";
import { readDialInput } from "../../lib/phone.mjs";
import {
  callbackCallBackEvents,
  callbackCloseEvent,
  callbackCreateEvent,
} from "./events.mjs";

export default function CallbacksList({
  view,
  agentId,
  onEvent,
  disabled = false,
  allowed,
  live = false,
}) {
  const mayWork = allowed?.("callbacksWork") !== false;
  const [open, setOpen] = useState(false);
  const [phone, setPhone] = useState("");
  const [phoneTouched, setPhoneTouched] = useState(false);
  const [name, setName] = useState("");
  const [reason, setReason] = useState("");
  const [lineId, setLineId] = useState(view.lines[0]?.id ?? "");
  const [problem, setProblem] = useState("");
  const chosenLine = lineId || view.lines[0]?.id || "";
  const phoneRead = readDialInput(phone, {
    live,
    touched: phoneTouched,
    intent: "callback",
    phoneOnly: true,
  });
  const phoneReady = phoneRead.kind === "ready";

  async function add(e) {
    e.preventDefault();
    if (!phoneReady) {
      setPhoneTouched(true);
      return;
    }
    if (!chosenLine) {
      setProblem("Choose a line.");
      return;
    }
    const event = callbackCreateEvent({
      phone: phoneRead.number,
      name,
      reason,
      lineId: chosenLine,
    });
    const outcome = await onEvent(event);
    if (outcome?.ok === false) {
      setProblem(outcome.error || "Could not add the callback.");
      return;
    }
    setProblem("");
    setPhone("");
    setPhoneTouched(false);
    setName("");
    setReason("");
    setOpen(false);
  }

  return (
    <Box
      title="Callbacks"
      action={
        mayWork ? (
          <button
            type="button"
            className="text"
            aria-expanded={open}
            onClick={() => {
              setProblem("");
              setOpen((value) => !value);
            }}
          >
            {open ? "Close" : "Add"}
          </button>
        ) : null
      }
    >
      {mayWork && open && (
        <form className="stackform lines-add-callback" onSubmit={add}>
          <NumberBox
            id="callback-number"
            label="Callback number"
            value={phone}
            live={live}
            touched={phoneTouched}
            intent="callback"
            phoneOnly
            onChange={(e) => {
              setPhone(e.target.value);
              setPhoneTouched(false);
              setProblem("");
            }}
            onBlur={() => {
              if (
                readDialInput(phone, {
                  live,
                  intent: "callback",
                  phoneOnly: true,
                }).kind === "partial"
              )
                setPhoneTouched(true);
            }}
            onPick={(value) => {
              setPhone(value);
              setPhoneTouched(false);
            }}
          />
          <label>
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label>
            Reason
            <input value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <label>
            Line
            <select
              value={chosenLine}
              onChange={(e) => setLineId(e.target.value)}
            >
              {view.lines.map((line) => (
                <option key={line.id} value={line.id}>
                  {line.name}
                </option>
              ))}
            </select>
          </label>
          {problem && (
            <small className="problem" role="alert">
              {problem}
            </small>
          )}
          <button className="primary" disabled={disabled || !phoneReady}>
            Save callback
          </button>
        </form>
      )}
      {!view.rows.length && !open && <p>No callbacks due</p>}
      {view.rows.map((row) => (
        <div className="item" key={row.id}>
          <strong>{row.name}</strong>
          {row.hint && <small className="quiet">{row.hint}</small>}
          <p>{row.summary}</p>
          <span className="quiet">{row.meta}</span>
          {row.calling ? (
            <div className="line">
              <span className="quiet">Calling…</span>
            </div>
          ) : (
            (row.notDue || (mayWork && (row.canCallBack || row.canClose))) && (
              <div className="line">
                {row.notDue && <span className="quiet">{row.retryText}</span>}
                {mayWork && row.canCallBack && (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={async () => {
                      for (const event of callbackCallBackEvents(row.callback, agentId)) {
                        await onEvent(event);
                      }
                    }}
                  >
                    Call back
                  </button>
                )}
                {mayWork && row.canClose && (
                  <button
                    type="button"
                    className="text"
                    disabled={disabled}
                    onClick={() => onEvent(callbackCloseEvent(row.id, row.closeReason))}
                  >
                    {row.closeLabel}
                  </button>
                )}
              </div>
            )
          )}
        </div>
      ))}
      {view.closedCount > 0 && (
        <details>
          <summary>Closed ({view.closedCount})</summary>
          {view.closed.map((row) => (
            <p key={row.id}>{row.label}</p>
          ))}
        </details>
      )}
    </Box>
  );
}
