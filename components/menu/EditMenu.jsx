"use client";
import { useEffect, useRef } from "react";
import { Box } from "../workspace/Kit";
import KeyEditor from "./KeyEditor";
import ProblemList from "./ProblemList";
import ReadOnlyMenu from "./ReadOnlyMenu";
import {
  MAX_KEYS,
  addKey,
  endingSummary,
  feedbackForKey,
  freeDigits,
  lineChoices,
  moveKey,
  removeKey,
  setGreeting,
  setSilence,
  unplacedFeedback,
  whenLabel,
} from "./model.mjs";

function EditableMenu({
  content,
  lines,
  problems,
  warnings,
  selectedIndex,
  onSelect,
  onChange,
}) {
  const keys = Array.isArray(content?.keys) ? content.keys : [];
  const listRef = useRef(null);
  const addRef = useRef(null);
  const greetingRef = useRef(null);
  const canAdd = keys.length < MAX_KEYS && freeDigits(keys).length > 0;

  useEffect(() => {
    const el = greetingRef.current;
    if (!el) return;
    const fit = () => {
      el.style.height = "auto";
      el.style.height = el.scrollHeight + "px";
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [content?.greeting]);

  function focusRow(target) {
    requestAnimationFrame(() => {
      const list = listRef.current;
      const row = list?.querySelector(`[data-key-row="${target.index}"]`);
      if (!row) {
        addRef.current?.focus();
        return;
      }
      const preferred = target.selector ? row.querySelector(target.selector) : null;
      const element = preferred && !preferred.disabled ? preferred : row.querySelector(".menu-key-head");
      element?.focus();
    });
  }

  function add() {
    if (!canAdd) return;
    const next = addKey(content, lines);
    onChange(next);
    const index = next.keys.length - 1;
    onSelect(index);
    focusRow({ index, selector: '[data-action="words"]' });
  }

  function remove(index) {
    const next = removeKey(content, index);
    onChange(next);
    const nextIndex = next.keys.length ? Math.min(index, next.keys.length - 1) : -1;
    onSelect(nextIndex);
    if (nextIndex >= 0) focusRow({ index: nextIndex, selector: ".menu-key-head" });
    else requestAnimationFrame(() => addRef.current?.focus());
  }

  function move(index, delta) {
    const next = moveKey(content, index, delta);
    onChange(next);
    onSelect(index + delta);
    focusRow({ index: index + delta, selector: `[data-action="${delta < 0 ? "up" : "down"}"]` });
  }

  return (
    <Box
      title="Edit menu"
      action={
        <button type="button" ref={addRef} onClick={add} disabled={!canAdd}>
          Add key
        </button>
      }
    >
      <p className="quiet menu-edit-hint">
        Open a key to change its words, digit, when it is read out, or where it leads.
      </p>
      <ProblemList
        problems={unplacedFeedback(problems, keys)}
        warnings={unplacedFeedback(warnings, keys)}
      />
      <div className="menu-edit-fields menu-fields">
        <label>
          Greeting
          <textarea
            ref={greetingRef}
            rows={2}
            value={String(content?.greeting ?? "")}
            onChange={(e) => onChange(setGreeting(content, e.target.value))}
            aria-invalid={feedbackForKey(problems, "greeting").length ? true : undefined}
          />
        </label>
        <ProblemList
          problems={feedbackForKey(problems, "greeting")}
          warnings={feedbackForKey(warnings, "greeting")}
        />
        <div className="between menu-key-heading">
          <span className="quiet menu-label">Keys</span>
          <span className="quiet">
            {keys.length} of {MAX_KEYS}
          </span>
        </div>
        {!keys.length && <p className="quiet menu-key-none">No keys yet. Use Add key to add one.</p>}
        <div className="menu-key-table">
          {keys.length > 0 && (
            <div className="menu-key-cols" aria-hidden="true">
              <span>Key</span>
              <span>Words</span>
              <span>Where it goes</span>
              <span />
            </div>
          )}
          <div className="menu-key-list" ref={listRef}>
            {keys.map((item, index) => {
              const open = selectedIndex === index;
              const keyProblems = feedbackForKey(problems, item.digit);
              const keyWarnings = feedbackForKey(warnings, item.digit);
              return (
                <div
                  className={"menu-key-row" + (open ? " open" : "")}
                  data-key-row={index}
                  key={index}
                >
                  <button
                    type="button"
                    className="menu-key-head"
                    aria-expanded={open}
                    onClick={() => onSelect(open ? -1 : index)}
                  >
                    <strong className="menu-key-digit">{item.digit}</strong>
                    <span className="menu-key-main">
                      <span className="menu-key-words">
                        {String(item?.words ?? "").trim() || "No words yet"}
                      </span>
                      <span className="quiet menu-key-meta">{whenLabel(item.when)}</span>
                    </span>
                    <span className="menu-key-where">
                      {endingSummary(item?.ending, lines)}
                    </span>
                    <span className="menu-key-mark" aria-hidden="true" />
                  </button>
                  {!open && <ProblemList problems={keyProblems} warnings={keyWarnings} />}
                  {open && (
                    <KeyEditor
                      content={content}
                      index={index}
                      item={item}
                      lines={lines}
                      problems={keyProblems}
                      warnings={keyWarnings}
                      isFirst={index === 0}
                      isLast={index === keys.length - 1}
                      onChange={onChange}
                      onMove={move}
                      onRemove={remove}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
        <label>
          When no key is pressed
          <select
            value={String(content?.silence?.lineId ?? "")}
            onChange={(e) => onChange(setSilence(content, e.target.value))}
            aria-invalid={feedbackForKey(problems, "silence").length ? true : undefined}
          >
            <option value="" disabled>
              Choose a line
            </option>
            {lineChoices(lines, content?.silence?.lineId).map((line) => (
              <option key={line.id} value={line.id}>
                {line.name}
              </option>
            ))}
          </select>
        </label>
        <ProblemList
          problems={feedbackForKey(problems, "silence")}
          warnings={feedbackForKey(warnings, "silence")}
        />
      </div>
    </Box>
  );
}

export default function EditMenu(props) {
  if (!props.canEdit) {
    return (
      <ReadOnlyMenu
        content={props.content}
        lines={props.lines}
        problems={props.problems}
        warnings={props.warnings}
      />
    );
  }
  return (
    <EditableMenu
      content={props.content}
      lines={props.lines}
      problems={props.problems}
      warnings={props.warnings}
      selectedIndex={props.selectedIndex}
      onSelect={props.onSelect}
      onChange={props.onChange}
    />
  );
}
