"use client";
import { useId } from "react";
import CallerScript from "./CallerScript";
import EditMenu from "./EditMenu";
import ProblemList from "./ProblemList";
import TestPanel from "./TestPanel";
import Versions from "./Versions";
import { phoneNumberLabel, publishStateLabel } from "./model.mjs";

export default function MenuPage({
  number,
  numbers = [],
  lines = [],
  canEdit,
  content,
  checks = { problems: [], warnings: [] },
  dirty,
  busy,
  status,
  conflict,
  actionError,
  putBackStopped,
  selectedIndex,
  onSelectNumber,
  onSelectKey,
  onChange,
  onSaveDraft,
  onDiscardDraft,
  onPublish,
  onReload,
  onPutBack,
  onView,
  onCloseStopped,
}) {
  const headingId = useId();
  const problems = checks?.problems ?? [];
  const warnings = checks?.warnings ?? [];
  const count = problems.length;
  const hasChanges = Boolean(dirty || number.draft);
  const countText = count
    ? `${count} ${count === 1 ? "problem" : "problems"} left to fix`
    : !hasChanges
      ? "No changes"
      : warnings.length
        ? "Ready to publish, with warnings"
        : "Ready to publish";

  return (
    <section className="section menu-section" aria-labelledby={headingId}>
      <div className="between section-head menu-head">
        <div className="menu-heading">
          <h2 id={headingId}>Phone menu</h2>
          <p className="quiet">
            What callers hear when they call this number, before they wait for a line.
          </p>
        </div>
        <div className="menu-number">
          {numbers.length > 1 ? (
            <label className="menu-number-picker">
              Number
              <select
                value={number.number}
                onChange={(event) => onSelectNumber(event.target.value)}
              >
                {numbers.map((item) => (
                  <option key={item.number} value={item.number}>
                    {phoneNumberLabel(item)}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <span className="quiet menu-number-label">{phoneNumberLabel(number)}</span>
          )}
        </div>
      </div>

      {canEdit ? (
        <div className="line menu-toolbar">
          <span className="quiet menu-state-label">{publishStateLabel(number, dirty)}</span>
          <div className="line menu-actions">
            <button type="button" onClick={onSaveDraft} disabled={!dirty || Boolean(busy)}>
              {busy === "save" ? "Saving…" : "Save draft"}
            </button>
            <button
              type="button"
              onClick={onDiscardDraft}
              disabled={(!dirty && !number.draft) || Boolean(busy)}
            >
              {busy === "discard" ? "Discarding…" : "Discard draft"}
            </button>
            <span className="menu-publish-wrap">
              <button
                type="button"
                className="primary"
                onClick={onPublish}
                disabled={Boolean(busy) || count > 0 || !hasChanges}
                aria-describedby="menu-publish-count"
              >
                Publish
              </button>
              <span
                id="menu-publish-count"
                className={count ? "menu-problem" : warnings.length ? "menu-warning" : "quiet"}
              >
                {countText}
              </span>
            </span>
          </div>
        </div>
      ) : null}

      {!canEdit ? (
        <p className="quiet menu-readonly-line">
          You can look at the menu but not change it.
        </p>
      ) : null}

      {number.live?.fallback ? (
        <div className="menu-notice" role="status">
          <p>
            <strong>Callers are hearing the starting menu.</strong>{" "}
            {number.live.problems?.length
              ? "The saved menu has these problems:"
              : "The saved menu no longer passes checks against the current lines."}
          </p>
          {number.live.problems?.length ? (
            <ul className="menu-notice-list">
              {number.live.problems.map((problem, index) => (
                <li key={`fallback-${problem.code || "x"}-${index}`}>
                  {problem.message}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {conflict ? (
        <div className="menu-notice menu-conflict" role="alert">
          <p>{conflict}</p>
          <button type="button" onClick={onReload}>
            Reload
          </button>
        </div>
      ) : null}

      {actionError ? (
        <div className="menu-notice menu-error" role="alert">
          <p>{actionError.message}</p>
          <ProblemList problems={actionError.problems || []} />
        </div>
      ) : null}

      {status ? (
        <p className="menu-status" role="status">
          {status}
        </p>
      ) : null}

      <div className="menu-layout">
        <div className="menu-part menu-caller">
          <CallerScript content={content} lines={lines} editable={canEdit} />
        </div>
        <div className="menu-part menu-edit">
          <EditMenu
            content={content}
            lines={lines}
            canEdit={canEdit}
            problems={problems}
            warnings={warnings}
            selectedIndex={selectedIndex}
            onSelect={onSelectKey}
            onChange={onChange}
          />
        </div>
        <div className="menu-part menu-test">
          <TestPanel key={number.number} content={content} lines={lines} />
        </div>
        <div className="menu-part menu-versions">
          <Versions
            number={number}
            versions={number.versions || []}
            canEdit={canEdit}
            stopped={putBackStopped}
            onView={onView}
            onPutBack={onPutBack}
            onCloseStopped={onCloseStopped}
          />
        </div>
      </div>
    </section>
  );
}
