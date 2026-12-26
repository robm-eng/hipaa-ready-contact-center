import { useEffect, useRef, useState } from "react";
import { Box } from "./Kit";
import { Keys } from "./CallBar";
import {
  OUTCOMES,
  WRAP_DRAFT_HINT,
  person,
  queueName,
  reasonText,
  valid,
  when,
  elapsed,
  visibleText,
} from "./model.mjs";
import { formatPhoneDisplay as fmt, readDialInput } from "../../lib/phone.mjs";

const DIAL_SEPARATOR = /[\s().+\-\u2010-\u2015\u2212]/;

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function deleteBefore(text, start, end) {
  if (start !== end) {
    return { text: text.slice(0, start) + text.slice(end), caret: start };
  }
  if (start <= 0) return { text, caret: 0 };
  let i = start;
  while (i > 0 && DIAL_SEPARATOR.test(text[i - 1])) i--;
  const at = i === 0 ? start - 1 : i - 1;
  return { text: text.slice(0, at) + text.slice(at + 1), caret: at };
}

// One number box shared by the dialer, the outside transfer panel and the
// callback form. It only draws what readDialInput returns, so every place that
// takes a phone number follows the same rules and shows the same messages.
export function NumberBox({
  id,
  label,
  value,
  onChange,
  live = false,
  intent = "call",
  phoneOnly = false,
  touched = false,
  contactMatch = false,
  helpId = id + "-help",
  inputRef,
  placeholder = "(212) 555-0123",
  ariaLabel = label,
  onBlur,
  onKeyDown,
  onSelect,
  onKeyUp,
  onClick,
  onFocus,
  onPick,
  extra,
}) {
  const shown = readDialInput(value, {
    live,
    touched,
    intent,
    phoneOnly,
    contactMatch,
  });
  const announcement =
    shown.kind === "ready" || shown.kind === "wrong" ? shown.message : "";
  return (
    <div className="dial-field">
      <label className="dial-label" htmlFor={id}>
        {label}
      </label>
      <div className="dial-line">
        <div className={"dial-box" + (shown.prefix ? " has-prefix" : "")}>
          {shown.prefix && (
            <span className="dial-prefix" aria-hidden="true">
              +1
            </span>
          )}
          <input
            id={id}
            ref={inputRef}
            type="tel"
            aria-label={ariaLabel}
            aria-describedby={helpId}
            aria-invalid={shown.kind === "wrong" ? "true" : undefined}
            value={value}
            onChange={onChange}
            onBlur={onBlur}
            onKeyDown={onKeyDown}
            onSelect={onSelect}
            onKeyUp={onKeyUp}
            onClick={onClick}
            onFocus={onFocus}
            placeholder={placeholder}
            autoComplete="off"
          />
        </div>
        {extra}
      </div>
      <div id={helpId} className={"dial-help " + shown.kind} data-kind={shown.kind}>
        <span>{shown.message}</span>
        {shown.suggest && onPick && (
          <button
            type="button"
            className="dial-suggest"
            onClick={() => onPick(shown.suggest.fill)}
          >
            {shown.suggest.text}
          </button>
        )}
      </div>
      <span
        className="sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {announcement}
      </span>
    </div>
  );
}

export function Dial({ d }) {
  const { s, post, agent, reason, disabled, live, softphoneOn, phone, allowed } = d;
  const [to, setTo] = useState("");
  const [touched, setTouched] = useState(false);
  const inputRef = useRef(null);
  const caretRef = useRef({ start: 0, end: 0 });
  const pendingCaret = useRef(null);

  const available = s.contacts.filter((c) => !live || valid(c.number, true));
  const query = to.trim().toLowerCase();
  const digitQuery = query.replace(/\D/g, "");
  const looksLikeNumber =
    query.length > 0 &&
    /^[\d\s().+\-\u2010-\u2015\u2212]+$/.test(to.trim()) &&
    digitQuery.length > 0;
  const nameMatches =
    query && !looksLikeNumber
      ? available.filter((c) =>
          String(c.label ?? "").toLowerCase().includes(query),
        )
      : [];
  const shown = readDialInput(to, {
    live,
    touched,
    contactMatch: nameMatches.length > 0,
  });
  const target = shown.kind === "ready" ? shown.number : "";
  const matches = available.filter((c) => {
    if (!query) return true;
    if (target && target === c.number) return true;
    if (String(c.label ?? "").toLowerCase().includes(query)) return true;
    if (looksLikeNumber) {
      const digits = String(c.number ?? "").replace(/\D/g, "");
      return digits.includes(digitQuery) || digitQuery.includes(digits);
    }
    return false;
  });
  const showContacts = shown.kind === "name" || matches.length > 0;

  useEffect(() => {
    const pos = pendingCaret.current;
    if (pos == null) return;
    pendingCaret.current = null;
    const el = inputRef.current;
    if (
      !el ||
      typeof document === "undefined" ||
      document.activeElement !== el
    )
      return;
    try {
      el.setSelectionRange(pos, pos);
    } catch {}
  }, [to]);

  const remember = (el) => {
    if (!el || typeof el.selectionStart !== "number") return;
    caretRef.current = {
      start: el.selectionStart,
      end:
        typeof el.selectionEnd === "number" ? el.selectionEnd : el.selectionStart,
    };
  };

  const readCaret = () => {
    const el = inputRef.current;
    if (
      el &&
      typeof document !== "undefined" &&
      document.activeElement === el &&
      typeof el.selectionStart === "number"
    ) {
      return {
        start: el.selectionStart,
        end:
          typeof el.selectionEnd === "number"
            ? el.selectionEnd
            : el.selectionStart,
      };
    }
    return caretRef.current;
  };

  const apply = (next, caret) => {
    setTo(next);
    setTouched(false);
    const pos = clamp(caret, 0, next.length);
    caretRef.current = { start: pos, end: pos };
    pendingCaret.current = pos;
  };

  const add = (value) => {
    const current = readCaret();
    const length = to.length;
    const start = clamp(current.start ?? length, 0, length);
    const end = clamp(current.end ?? start, start, length);
    if (value === "+") {
      if (start !== 0 || to.startsWith("+")) return;
      apply("+" + to.slice(end), 1);
      return;
    }
    apply(to.slice(0, start) + value + to.slice(end), start + value.length);
  };

  const erase = () => {
    const current = readCaret();
    const length = to.length;
    const start = clamp(current.start ?? length, 0, length);
    const end = clamp(current.end ?? start, start, length);
    const next = deleteBefore(to, start, end);
    if (next.text === to) return;
    apply(next.text, next.caret);
  };

  const pickNumber = (value) => {
    setTo(value);
    setTouched(false);
    caretRef.current = { start: value.length, end: value.length };
    pendingCaret.current = value.length;
  };

  return (
    <Box title="New call" className="dialer">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (shown.kind === "partial") {
            setTouched(true);
            return;
          }
          if (!reason && !disabled && target && allowed?.("callDial") !== false)
            post(
              "calls",
              { action: "outbound", agentId: agent.id, destination: target },
              "Calling",
            );
        }}
      >
        <NumberBox
          id="dial-number"
          helpId="dial-help"
          label="Phone number or contact"
          value={to}
          live={live}
          touched={touched}
          contactMatch={nameMatches.length > 0}
          inputRef={inputRef}
          onPick={pickNumber}
          onChange={(e) => {
            const el = e.target;
            setTo(el.value);
            setTouched(false);
            caretRef.current = {
              start:
                typeof el.selectionStart === "number"
                  ? el.selectionStart
                  : el.value.length,
              end:
                typeof el.selectionEnd === "number"
                  ? el.selectionEnd
                  : el.value.length,
            };
          }}
          onBlur={() => {
            if (readDialInput(to, { live }).kind === "partial")
              setTouched(true);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            if (readDialInput(to, { live }).kind === "partial") {
              e.preventDefault();
              setTouched(true);
            }
          }}
          onSelect={(e) => remember(e.currentTarget)}
          onKeyUp={(e) => remember(e.currentTarget)}
          onClick={(e) => remember(e.currentTarget)}
          onFocus={(e) => remember(e.currentTarget)}
          extra={
            allowed?.("callDial") !== false && (
              <>
                <button
                  className="primary"
                  disabled={disabled || !!reason || !target}
                >
                  Call
                </button>
                {softphoneOn && reason === "Start phone" && phone && (
                  <button
                    type="button"
                    className="sp-start"
                    onClick={() => {
                      try {
                        void phone.activate();
                      } catch {}
                    }}
                  >
                    Start phone
                  </button>
                )}
              </>
            )
          }
        />
        {reason && reasonText(reason) && (
          <p className="call-error" role="status">
            {reasonText(reason)}
          </p>
        )}
        {d.error && (
          <p className="call-error" role="alert">
            {d.error}
          </p>
        )}
        <div className="dial-layout">
          <Keys mode="dial" add={add} onDelete={erase} />
          <div className="contacts">
            {showContacts && (
              <>
                <h3 className="dial-side-title">Contacts</h3>
                {matches.length > 0 ? (
                  matches.map((c) => (
                    <button
                      type="button"
                      key={c.id}
                      aria-pressed={target === c.number}
                      onClick={() => pickNumber(fmt(c.number))}
                    >
                      <span>{c.label}</span>
                      <span>{fmt(c.number)}</span>
                      <span className="quiet">
                        {s.queues.find((q) => q.id === c.queue_id)?.name}
                      </span>
                    </button>
                  ))
                ) : (
                  <p className="quiet">No contacts match.</p>
                )}
              </>
            )}
          </div>
        </div>
        {live && !reason && (
          <p className="dial-note">
            {softphoneOn
              ? "You will hear the person when they answer."
              : "Your saved phone rings first. Answer it to dial the contact."}
          </p>
        )}
      </form>
    </Box>
  );
}

export function ReasonBox({ reason }) {
  return (
    <Box title="Reason for calling">
      <p className="reason">{reason || "No reason was captured."}</p>
    </Box>
  );
}

export function NotesForm({
  label = "Notes",
  notes = "",
  onNotes,
  rows = 4,
  placeholder,
  readOnly = false,
  notesDisabled = false,
  hint = "",
  outcomes = null,
  outcome = null,
  onOutcome,
  outcomeRef,
  onSubmit,
  disabled = false,
  submitLabel = "Finish wrap-up",
  allowed = null,
}) {
  return (
    <form
      className="notes"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit?.(e);
      }}
    >
      <label>
        {label}
        <textarea
          rows={rows}
          placeholder={placeholder}
          readOnly={readOnly}
          value={notes}
          disabled={notesDisabled}
          onChange={onNotes ? (e) => onNotes(e.target.value) : undefined}
        />
      </label>
      {hint ? <small>{hint}</small> : null}
      {outcomes && allowed?.("wrapOutcome") !== false && (
        <>
          <fieldset className="outcomes">
            <legend>Outcome (required)</legend>
            {outcomes.map((x, i) => (
              <label className="pick" key={x}>
                <input
                  ref={i ? undefined : outcomeRef}
                  type="radio"
                  name="outcome"
                  required
                  checked={outcome === x}
                  onChange={() => onOutcome?.(x)}
                />
                <span>{x}</span>
              </label>
            ))}
          </fieldset>
          <button className="primary" disabled={disabled || !outcome}>
            {submitLabel}
          </button>
        </>
      )}
    </form>
  );
}

export function Interaction({ d, draft, edit, clear, cancelDraft }) {
  const { stage: c, call, wrap, s, post, disabled, allowed } = d;
  const outcome = useRef(null);
  useEffect(() => {
    if (wrap && document.visibilityState === "visible")
      outcome.current?.focus();
  }, [wrap?.id]);
  const who = person(s, c);
  return (
    <>
      <ReasonBox reason={!who.ambiguous ? visibleText(c.reason ?? "", { record: c }) : ""} />
      {(call || wrap) && (
        <NotesForm
          notes={draft.notes || ""}
          onNotes={(notes) => edit({ notes })}
          rows={wrap ? 4 : 8}
          placeholder="Write what you discussed"
          notesDisabled={!!d.pending}
          hint={WRAP_DRAFT_HINT}
          outcomes={wrap ? OUTCOMES : null}
          allowed={allowed}
          outcome={draft.outcome}
          onOutcome={(value) => edit({ outcome: value })}
          outcomeRef={outcome}
          disabled={disabled}
          onSubmit={async () => {
            if (wrap && draft.outcome) {
              await cancelDraft?.();
              if (
                await post(
                  "calls/" + encodeURIComponent(c.id),
                  {
                    action: "dispose",
                    disposition: draft.outcome,
                    notes: draft.notes || "",
                  },
                  "Updating call",
                )
              )
                clear();
              else
                edit({
                  notes: draft.notes || "",
                  outcome: draft.outcome || null,
                });
            }
          }}
        />
      )}
    </>
  );
}

export function Customer({ d }) {
  const { stage: c, s } = d;
  const who = person(s, c);
  return (
    <>
      {(c.ivr_choice || who.ambiguous) && (
        <Box title="Before you talk">
          {c.ivr_choice && <p>Menu choice: {c.ivr_choice}</p>}
          {who.ambiguous && (
            <p>Several contacts share this number. Confirm who is calling.</p>
          )}
        </Box>
      )}
      {who.callbacks.length > 0 && (
        <Box title="Open callbacks">
          {who.callbacks.map((x) => (
            <p key={x.id}>{visibleText(x.reason ?? "", { record: x })}</p>
          ))}
        </Box>
      )}
      <Box title="Previous calls">
        {!who.prior.length && <p>None on record</p>}
        <ol className="log prev">
          {who.prior.slice(0, 6).map((x) => (
            <li key={x.id}>
              <strong>{x.disposition}</strong>
              <span className="quiet prev-right">{when(x.created_at)}</span>
              <span className="quiet">{queueName(s, x)}</span>
              {x.connected_at && x.ended_at && (
                <span className="quiet prev-right">
                  {elapsed(x.connected_at, Date.parse(x.ended_at))}
                </span>
              )}
              {x.wrap_notes && <p>{x.wrap_notes}</p>}
            </li>
          ))}
        </ol>
      </Box>
    </>
  );
}
