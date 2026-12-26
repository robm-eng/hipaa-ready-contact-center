"use client";
import ProblemList from "./ProblemList";
import {
  ENDING_OPTIONS,
  WHEN_OPTIONS,
  digitOptions,
  lineChoices,
  setKeyEndingKind,
  setKeyLine,
  setKeyMessage,
  updateKey,
  wordsStartWithPress,
} from "./model.mjs";

function LineSelect({ value, lines, onChange, label }) {
  return (
    <label>
      {label}
      <select value={String(value ?? "")} onChange={(e) => onChange(e.target.value)}>
        <option value="" disabled>
          Choose a line
        </option>
        {lineChoices(lines, value).map((line) => (
          <option key={line.id} value={line.id}>
            {line.name}
          </option>
        ))}
      </select>
    </label>
  );
}

export default function KeyEditor({
  content,
  index,
  item,
  lines = [],
  problems = [],
  warnings = [],
  isFirst,
  isLast,
  onChange,
  onMove,
  onRemove,
}) {
  const kind = item?.ending?.kind ?? "line";
  return (
    <div className="menu-key-fields menu-fields">
      <div className="menu-field-grid">
        <label>
          Key pressed
          <select
            value={String(item?.digit ?? "")}
            onChange={(e) => onChange(updateKey(content, index, { digit: e.target.value }))}
            aria-invalid={problems.length ? true : undefined}
          >
            {digitOptions(content, index).map((digit) => (
              <option key={digit} value={digit}>
                {digit}
              </option>
            ))}
          </select>
        </label>
        <label>
          When it is read out
          <select
            value={item?.when ?? "later"}
            onChange={(e) => onChange(updateKey(content, index, { when: e.target.value }))}
          >
            {WHEN_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label>
        Words after “Press {item?.digit ?? ""}”
        <input
          type="text"
          data-action="words"
          value={String(item?.words ?? "")}
          placeholder="to speak with someone"
          onChange={(e) => onChange(updateKey(content, index, { words: e.target.value }))}
          aria-invalid={problems.length ? true : undefined}
        />
      </label>
      {wordsStartWithPress(item?.words) ? (
        <p className="quiet menu-field-hint">
          The menu already says “Press {item?.digit ?? ""}”. Start with “to” or “for”, for
          example “to speak with someone”.
        </p>
      ) : null}
      <label>
        Where it leads
        <select
          value={kind}
          onChange={(e) => onChange(setKeyEndingKind(content, index, e.target.value, lines))}
        >
          {ENDING_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      {(kind === "line" || kind === "callback") && (
        <LineSelect
          label={kind === "callback" ? "Line for the callback" : "Line"}
          value={item?.ending?.lineId ?? ""}
          lines={lines}
          onChange={(lineId) => onChange(setKeyLine(content, index, lineId))}
        />
      )}
      {kind === "message" && (
        <label>
          Message to say
          <textarea
            rows={2}
            value={String(item?.ending?.text ?? "")}
            onChange={(e) => onChange(setKeyMessage(content, index, e.target.value))}
          />
        </label>
      )}
      <ProblemList problems={problems} warnings={warnings} />
      <div className="line menu-key-actions">
        <button
          type="button"
          data-action="up"
          disabled={isFirst}
          onClick={() => onMove(index, -1)}
        >
          Move up
        </button>
        <button
          type="button"
          data-action="down"
          disabled={isLast}
          onClick={() => onMove(index, 1)}
        >
          Move down
        </button>
        <button type="button" className="rowlink" onClick={() => onRemove(index)}>
          Remove key
        </button>
      </div>
    </div>
  );
}
