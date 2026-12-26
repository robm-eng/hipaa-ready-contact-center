"use client";
import { useEffect, useState } from "react";
import { lineLimitsView } from "./view.mjs";
import { lineLimitsEvent } from "./events.mjs";

export default function LineLimitsForm({ state, lineId, onEvent, allowed }) {
  const mayManage = allowed?.("linesManage") !== false;
  const view = lineLimitsView(state, lineId);
  const [form, setForm] = useState(view?.values ?? {});
  const [errors, setErrors] = useState({});
  const [problem, setProblem] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    const next = lineLimitsView(state, lineId);
    setForm(next?.values ?? {});
    setErrors({});
    setProblem("");
    setSaved(false);
  }, [lineId]);

  if (!view || !mayManage) return null;

  const set = (field) => (e) => {
    const value = e.target.value;
    setForm((current) => ({ ...current, [field]: value }));
    setSaved(false);
    if (errors[field]) {
      setErrors((current) => {
        const next = { ...current };
        delete next[field];
        return next;
      });
    }
  };

  function chooseAfter(after) {
    setForm((current) => ({ ...current, after }));
    setSaved(false);
  }

  function chooseMoveTarget(value) {
    setForm((current) => ({
      ...current,
      overflowQueueId: value,
      after: value ? "move" : "offer",
    }));
    setSaved(false);
  }

  async function save(e) {
    e.preventDefault();
    setProblem("");
    setSaved(false);
    const checked = lineLimitsEvent(state, lineId, form);
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    setErrors({});
    const outcome = await onEvent(checked.event);
    if (outcome?.ok === false) {
      setProblem(outcome.error || "Could not save the line.");
      return;
    }
    setSaved(true);
  }

  const messages = [...new Set([...Object.values(errors), problem].filter(Boolean))];
  const invalid = (field) => (errors[field] ? true : undefined);

  return (
    <section className="section lines-limits">
      <div className="between section-head">
        <h2>{view.title}</h2>
      </div>
      <form className="field-rows" onSubmit={save}>
        <label>
          <span>Open hours</span>
          <span className="hours">
            <select aria-label="Days" value={form.days} onChange={set("days")} aria-invalid={invalid("days")}>
              <option value="weekdays">Monday to Friday</option>
              <option value="everyday">Every day</option>
            </select>
            <input
              type="text"
              aria-label="Opens"
              value={form.open}
              onChange={set("open")}
              aria-invalid={invalid("open")}
            />
            <input
              type="text"
              aria-label="Closes"
              value={form.close}
              onChange={set("close")}
              aria-invalid={invalid("close")}
            />
            <select
              aria-label="Time zone"
              value={form.timezone}
              onChange={set("timezone")}
              aria-invalid={invalid("timezone")}
            >
              {view.timezones.map((zone) => (
                <option key={zone} value={zone}>
                  {zone}
                </option>
              ))}
            </select>
          </span>
        </label>
        <label>
          <span>After-hours message</span>
          <input
            type="text"
            value={form.afterHoursMessage}
            onChange={set("afterHoursMessage")}
            aria-invalid={invalid("afterHoursMessage")}
          />
        </label>
        <label>
          <span>Longest wait, minutes</span>
          <input
            type="number"
            min="1"
            value={form.maxWaitMinutes}
            onChange={set("maxWaitMinutes")}
            aria-invalid={invalid("maxWaitMinutes")}
          />
        </label>
        <fieldset>
          <legend>When the longest wait is reached</legend>
          <label className="check">
            <input
              type="radio"
              name="after"
              value="offer"
              checked={form.after === "offer"}
              onChange={() => chooseAfter("offer")}
            />
            Offer a call back again and keep waiting
          </label>
          <label className="check">
            <input
              type="radio"
              name="after"
              value="move"
              checked={form.after === "move"}
              onChange={() => chooseAfter("move")}
            />
            Move to another line only when it is open, has room and has staff
            signed in
          </label>
        </fieldset>
        <label>
          <span>Move to</span>
          <select
            value={form.after === "move" ? form.overflowQueueId : ""}
            onChange={(e) => chooseMoveTarget(e.target.value)}
            aria-invalid={invalid("overflowQueueId")}
          >
            <option value="">No other line</option>
            {view.otherLines.map((line) => (
              <option key={line.id} value={line.id}>
                {line.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Most callers allowed to wait</span>
          <input
            type="number"
            min="1"
            value={form.maxWaiting}
            onChange={set("maxWaiting")}
            aria-invalid={invalid("maxWaiting")}
          />
          <small>
            Leave blank for no limit. A full line offers a call back, then ends
            with a goodbye.
          </small>
        </label>
        {messages.length > 0 && (
          <p className="problem" role="alert">
            {messages.join(" ")}
          </p>
        )}
        {saved && (
          <p className="lines-saved" role="status">
            Saved. Used on the next call.
          </p>
        )}
        <div className="line">
          <button className="primary" type="submit">
            Save line
          </button>
        </div>
      </form>
    </section>
  );
}
