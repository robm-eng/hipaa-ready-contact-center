"use client";
import { useEffect, useRef, useState } from "react";
import { Box } from "../workspace/Kit";
import CallBar from "../workspace/CallBar";
import { NotesForm, NumberBox, ReasonBox } from "../workspace/Interaction";
import { readDialInput } from "../../lib/phone.mjs";
import { visibleText } from "../workspace/model.mjs";
import { TRANSFER_FAILED_MESSAGE } from "../../lib/refusal-messages.mjs";

function savedLabel(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

function TransferPanel({ record, query, setQuery, selectedKey, onSelect, onAction, onOutside, allowed }) {
  const searchRef = useRef(null);
  useEffect(() => {
    searchRef.current?.focus();
  }, []);
  const { picker, caller } = record;
  const canTransfer = allowed?.("callTransfer") !== false;
  const canBringIn = allowed?.("callBringIn") !== false;
  const canTransferOutside = allowed?.("callTransferOutside") !== false;
  const q = query.trim().toLowerCase();
  const rows = picker.rows.filter(
    (r) =>
      (r.kind !== "outside" || canTransferOutside) &&
      `${r.name} ${r.info}`.toLowerCase().includes(q),
  );
  const selected = rows.find((r) => r.key === selectedKey) ?? null;
  const kind = selected?.kind ?? null;
  const transferAllowed = kind === "outside" ? canTransferOutside : canTransfer;
  const disabled = !selected || selected.blocked;
  const go = (mode) => {
    if (disabled) return;
    if (selected.kind === "outside") {
      onOutside?.();
    } else if (selected.kind === "line") {
      onAction({ type: "start_transfer", kind: "send_straight", target: { kind: "line", id: selected.id } });
    } else if (selected.kind === "agent") {
      if (mode === "bring_in") onAction({ type: "bring_in", agentId: selected.id });
      else onAction({ type: "start_transfer", kind: mode, target: { kind: "agent", id: selected.id } });
    }
  };
  return (
    <div className="transfer">
      <label>
        Find a person or line
        <input
          ref={searchRef}
          type="search"
          value={query}
          aria-label="Find a person or line"
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      <fieldset>
        <legend className="sr-only">Send {caller.firstName} to</legend>
        {rows.map((row) => (
          <label className="pick" key={row.key}>
            <input
              type="radio"
              name="transfer-to"
              checked={selectedKey === row.key}
              disabled={row.blocked}
              onChange={() => onSelect(row)}
            />
            <span>{row.name}</span>
            <span className="quiet">{row.info}</span>
            {row.status ? <span className="quiet end">{row.status}</span> : null}
          </label>
        ))}
        {!rows.length && <p className="quiet">No person or line matches.</p>}
      </fieldset>
      <div className="line">
        {transferAllowed && (
          <button
            type="button"
            className={kind !== "line" ? "primary" : ""}
            disabled={disabled || kind === "line"}
            onClick={() => go("talk_first")}
          >
            Talk first
          </button>
        )}
        {canBringIn && (
          <button
            type="button"
            disabled={disabled || kind !== "agent"}
            onClick={() => go("bring_in")}
          >
            Bring in
          </button>
        )}
        {transferAllowed && (
          <button
            type="button"
            className={kind === "line" ? "primary" : ""}
            disabled={disabled || kind === "outside"}
            onClick={() => go("send_straight")}
          >
            Send straight
          </button>
        )}
        <small>{picker.help}</small>
      </div>
    </div>
  );
}

function OutsidePanel({ record, number, setNumber, onAction, onBack, allowed, live }) {
  const numberRef = useRef(null);
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    numberRef.current?.focus();
  }, []);
  const mayTransferOutside = allowed?.("callTransferOutside") !== false;
  const read = readDialInput(number, {
    live,
    touched,
    intent: "transfer",
    phoneOnly: true,
  });
  const valid = read.kind === "ready";
  const start = (kind) => {
    if (mayTransferOutside && valid)
      onAction({
        type: "start_transfer",
        kind,
        target: { kind: "outside", number: read.number },
      });
  };
  return (
    <div className="transfer">
      <button type="button" className="text outside-back" onClick={onBack}>
        Back to list
      </button>
      <NumberBox
        id="outside-number"
        label="Outside number"
        value={number}
        live={live}
        touched={touched}
        intent="transfer"
        phoneOnly
        inputRef={numberRef}
        onChange={(e) => {
          setNumber(e.target.value);
          setTouched(false);
        }}
        onBlur={() => {
          if (
            readDialInput(number, {
              live,
              intent: "transfer",
              phoneOnly: true,
            }).kind === "partial"
          )
            setTouched(true);
        }}
        onPick={(value) => {
          setNumber(value);
          setTouched(false);
        }}
      />
      <p className="quiet outside-note">{record.outsideForm.note}</p>
      <p className="outside-warning">{record.outsideForm.warning}</p>
      {mayTransferOutside && (
        <div className="line">
          <button type="button" className="primary" disabled={!valid} onClick={() => start("talk_first")}>
            Talk first
          </button>
          <button type="button" disabled={!valid} onClick={() => start("send_straight")}>
            Send straight
          </button>
        </div>
      )}
    </div>
  );
}

function TransferNotes({ record, note, setNote, outcome, setOutcome, onSave }) {
  const saved = savedLabel(record.notesSavedAt);
  if (record.screen === "wrap-up" && record.wrap) {
    return (
      <NotesForm
        notes={note}
        onNotes={setNote}
        rows={4}
        hint={record.wrap.draftHint}
        outcomes={record.wrap.options}
        outcome={outcome}
        onOutcome={setOutcome}
        onSubmit={() => onSave?.()}
      />
    );
  }
  if (record.notesReadOnly) {
    return (
      <NotesForm
        label={record.offer?.notesLabel ?? "Notes so far"}
        notes={record.notes ?? ""}
        rows={4}
        readOnly
        hint={saved ? `Saved ${saved}.` : ""}
      />
    );
  }
  return (
    <NotesForm
      notes={note}
      onNotes={setNote}
      rows={4}
      hint={saved ? `Saved ${saved}.` : ""}
    />
  );
}

function DoneBlock({ record }) {
  const done = record.done;
  return (
    <>
      <Box title="Wrap-up saved" className="done-summary">
        <p className="reason">{done.message}</p>
        <p className="quiet">
          Final result: {record.finalOutcome ?? done.outcome}
        </p>
        {record.parts?.length > 0 && (
          <ul className="part-list">
            {record.parts.map((p) => (
              <li key={p.id}>
                <strong>{p.name}</strong>
                <span className="quiet">
                  {p.outcome ?? (p.endedAt ? "Not recorded" : "Still on the call")}
                  {p.endedAt ? ` · ended ${new Date(p.endedAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Box>
      <ReasonBox reason={record.caller.reason} />
    </>
  );
}

export default function TransferScreen({
  record,
  panel = null,
  onPanel,
  initialOutside = "",
  notice = "",
  error = "",
  onAction,
  muted: mutedControl,
  held: heldControl,
  onToggleMute,
  onToggleHold,
  allowed,
  draft = null,
  onDraft,
  onSaved,
  live = false,
}) {
  const { bar, caller, offer, privateTalk, take, wrap, participants } = record;
  const panelOpen = panel && ["transfer", "outside", "keys"].includes(panel) &&
    (record.screen === "live" || record.screen === "gate");
  const transferPanelOpen = panelOpen && (panel === "transfer" || panel === "outside");
  const transferButtonRef = useRef(null);
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState(() => {
    const rows = record.picker?.rows ?? [];
    return (rows.find((r) => r.kind === "agent" && !r.blocked) ?? rows.find((r) => !r.blocked))?.key ?? null;
  });
  const [outsideNumber, setOutsideNumber] = useState(
    initialOutside ? visibleText(initialOutside, { empty: "" }) : "",
  );
  const [note, setNote] = useState(record.notes ?? "");
  const [outcome, setOutcome] = useState(record.wrap?.selected ?? null);
  const draftMode = draft != null;
  const [mutedLocal, setMuted] = useState(false);
  const [heldLocal, setHeld] = useState(false);
  const [localError, setLocalError] = useState("");

  useEffect(() => {
    setOutcome(record.wrap?.selected ?? null);
  }, [record.wrap?.partId, record.wrap?.selected]);

  useEffect(() => {
    const t = setTimeout(() => setNote(record.notes ?? ""), 0);
    return () => clearTimeout(t);
  }, [record.notes]);

  useEffect(() => {
    if (panel && record.screen !== "live" && record.screen !== "gate") onPanel?.(null);
  }, [panel, record.screen, onPanel]);

  const refocusTransfer = useRef(false);
  useEffect(() => {
    if (transferPanelOpen || !refocusTransfer.current) return;
    refocusTransfer.current = false;
    const frame = requestAnimationFrame(() => transferButtonRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [transferPanelOpen]);
  useEffect(() => {
    if (!transferPanelOpen) return;
    function onKeyDown(e) {
      if (e.key !== "Escape") return;
      e.preventDefault();
      refocusTransfer.current = true;
      onPanel?.(null);
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [transferPanelOpen, onPanel]);

  const handle = (action) => {
    setLocalError("");
    const finish = (r) => {
      if (r && r.ok === false) {
        setLocalError(r.message || TRANSFER_FAILED_MESSAGE);
        return;
      }
      if (action?.type === "save_outcome") onSaved?.();
    };
    const result = onAction?.(action);
    if (result && typeof result.then === "function") {
      result.then(finish);
    } else {
      finish(result);
    }
  };

  const sendDtmf = async (action, extra = {}) => {
    if (action !== "dtmf" || !extra.digits) return false;
    setLocalError("");
    const result = await onAction?.({ type: "dtmf", digits: extra.digits });
    if (result && result.ok === false) {
      setLocalError(result.message || TRANSFER_FAILED_MESSAGE);
      return false;
    }
    return result !== false;
  };

  const selectRow = (row) => {
    setSelectedKey(row.key);
    if (row.kind === "outside") onPanel?.("outside");
  };

  const muted = typeof mutedControl === "boolean" ? mutedControl : mutedLocal;
  const held = typeof heldControl === "boolean" ? heldControl : heldLocal;
  const toggleMute = () => {
    if (!onToggleMute) return setMuted((v) => !v);
    const result = onToggleMute();
    if (result && typeof result.then === "function") {
      result.then((r) => {
        if (r && r.ok === false) setLocalError(r.message || TRANSFER_FAILED_MESSAGE);
      });
    } else if (result && result.ok === false) {
      setLocalError(result.message || TRANSFER_FAILED_MESSAGE);
    }
  };
  const toggleHold = () => {
    if (!onToggleHold) return setHeld((v) => !v);
    const result = onToggleHold();
    if (result && typeof result.then === "function") {
      result.then((r) => {
        if (r && r.ok === false) setLocalError(r.message || TRANSFER_FAILED_MESSAGE);
      });
    } else if (result && result.ok === false) {
      setLocalError(result.message || TRANSFER_FAILED_MESSAGE);
    }
  };
  const shownError = localError || error;
  const noteValue = draftMode ? (draft.notes ?? "") : note;
  const outcomeValue = draftMode
    ? (draft.outcome ?? record.wrap?.selected ?? null)
    : outcome;
  const changeNote = (value) => {
    if (draftMode) onDraft?.({ notes: value });
    else setNote(value);
  };
  const changeOutcome = (value) => {
    if (draftMode) onDraft?.({ outcome: value });
    else setOutcome(value);
  };
  const notesProps = {
    record,
    note: noteValue,
    setNote: changeNote,
    outcome: outcomeValue,
    setOutcome: changeOutcome,
    onSave: () =>
      wrap &&
      outcomeValue &&
      handle({
        type: "save_outcome",
        partId: wrap.partId,
        outcome: outcomeValue,
        notes: noteValue,
      }),
  };
  const hasPanes = record.screen !== "idle" && record.screen !== "observer" && record.caller;

  return (
    <div className="sheet transfer-screen">
      <header>
        <CallBar
          bar={bar}
          facts={record.big}
          seed={caller?.phone || caller?.name || "call"}
          panel={panelOpen ? panel : null}
          transferButtonRef={transferButtonRef}
          muted={muted}
          held={held}
          privateTalk={privateTalk}
          take={take}
          onToggleMute={toggleMute}
          onToggleHold={toggleHold}
          onPanel={onPanel}
          onAction={handle}
          send={sendDtmf}
        >
          {panelOpen && panel === "transfer" && (
            <TransferPanel
              record={record}
              query={query}
              setQuery={setQuery}
              selectedKey={selectedKey}
              onSelect={selectRow}
              onAction={handle}
              onOutside={() => onPanel?.("outside")}
              allowed={allowed}
            />
          )}
          {panelOpen && panel === "outside" && (
            <OutsidePanel
              record={record}
              number={outsideNumber}
              setNumber={setOutsideNumber}
              onAction={handle}
              onBack={() => onPanel?.("transfer")}
              allowed={allowed}
              live={live}
            />
          )}
        </CallBar>
      </header>
      {shownError && (
        <div className="notice alert" role="alert">
          {shownError}
          <button type="button" onClick={() => setLocalError("")}>
            Dismiss
          </button>
        </div>
      )}
      {!shownError && notice && (
        <div className="notice" role="status">
          {notice}
        </div>
      )}
      <main className="flush">
        {!hasPanes ? (
          <div className="empty-state">
            <h2>{record.screen === "observer" ? "You’re not on this call" : "No call is active"}</h2>
            <p className="quiet">
              {record.screen === "observer"
                ? `${caller?.name ?? "The caller"} is with another staff member.`
                : "When a call starts, it will appear here."}
            </p>
          </div>
        ) : (
          <div className="panes">
            <div className="pane center">
              {record.screen === "take" && take && (
                <section className="section take-card">
                  <p className="reason">{take.copy}</p>
                </section>
              )}
              {record.screen === "owner-lost" && (
                <section className="section">
                  <p className="reason">Your screen dropped. The caller is on hold while you reconnect.</p>
                </section>
              )}
              {record.screen === "joining" && (
                <section className="section">
                  <p className="reason">Connecting you to the call. Stay on this screen.</p>
                </section>
              )}
              {record.screen === "offer" && offer && (
                <>
                  <section className="section">
                    <div className="between section-head">
                      <h2>{offer.title}</h2>
                    </div>
                    <p className="reason">{caller.reason}</p>
                  </section>
                  <TransferNotes {...notesProps} />
                </>
              )}
              {(record.screen === "private-talk" || record.screen === "live" ||
                record.screen === "three-way" || record.screen === "line-dialing" ||
                record.screen === "outside-dialing" || record.screen === "outside-waiting" ||
                record.screen === "waiting") && (
                <>
                  {record.screen === "private-talk" && record.role === "target" && offer ? (
                    <section className="section">
                      <div className="between section-head">
                        <h2>{offer.title}</h2>
                      </div>
                      <p className="reason">{caller.reason}</p>
                    </section>
                  ) : (
                    <ReasonBox reason={record.caller.reason} />
                  )}
                  <TransferNotes {...notesProps} />
                </>
              )}
              {record.screen === "gate" && (
                <>
                  <ReasonBox reason={record.caller.reason} />
                  <TransferNotes {...notesProps} />
                </>
              )}
              {record.screen === "take" && (
                <>
                  <ReasonBox reason={record.caller.reason} />
                  <TransferNotes {...notesProps} />
                </>
              )}
              {record.screen === "owner-lost" && (
                <>
                  <ReasonBox reason={record.caller.reason} />
                  <TransferNotes {...notesProps} />
                </>
              )}
              {record.screen === "joining" && (
                <>
                  <ReasonBox reason={record.caller.reason} />
                  <TransferNotes {...notesProps} />
                </>
              )}
              {record.screen === "wrap-up" && wrap && (
                <>
                  <ReasonBox reason={record.caller.reason} />
                  <TransferNotes {...notesProps} />
                </>
              )}
              {record.screen === "done" && <DoneBlock record={record} />}
            </div>
            <div className="pane aside">
              <Box title={record.asideTitle}>
                {participants.map((p) => (
                  <div className="item" key={p.key}>
                    <strong>{p.name}</strong>
                    <span className="quiet">{p.detail}</span>
                  </div>
                ))}
              </Box>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
