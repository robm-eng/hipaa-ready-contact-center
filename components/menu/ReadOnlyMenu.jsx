"use client";
import { Box } from "../workspace/Kit";
import ProblemList from "./ProblemList";
import {
  MAX_KEYS,
  endingSummary,
  feedbackForKey,
  lineName,
  unplacedFeedback,
  whenLabel,
} from "./model.mjs";

export default function ReadOnlyMenu({ content, lines = [], problems = [], warnings = [] }) {
  const keys = Array.isArray(content?.keys) ? content.keys : [];
  return (
    <Box title="Menu settings">
      <ProblemList
        problems={unplacedFeedback(problems, keys)}
        warnings={unplacedFeedback(warnings, keys)}
      />
      <div className="menu-ro-fields menu-fields">
        <div className="menu-ro-row">
          <span className="quiet menu-label">Greeting</span>
          <p>{String(content?.greeting ?? "").trim() || "No greeting yet"}</p>
          <ProblemList
            problems={feedbackForKey(problems, "greeting")}
            warnings={feedbackForKey(warnings, "greeting")}
          />
        </div>
        <div className="menu-ro-row menu-ro-keys">
          <div className="between menu-key-heading">
            <span className="quiet menu-label">Keys</span>
            <span className="quiet">
              {keys.length} of {MAX_KEYS}
            </span>
          </div>
          {keys.length ? (
            <div className="menu-key-table">
              <div className="menu-key-cols" aria-hidden="true">
                <span>Key</span>
                <span>Words</span>
                <span>Where it goes</span>
                <span />
              </div>
              <div className="menu-key-list menu-ro-list">
                {keys.map((key, index) => (
                  <div className="menu-ro-key" key={`ro-${index}`}>
                    <div className="menu-ro-key-head">
                      <strong className="menu-key-digit">{key.digit}</strong>
                      <span className="menu-key-main">
                        <span className="menu-key-words">
                          {String(key?.words ?? "").trim() || "No words to read out"}
                        </span>
                        <span className="quiet menu-key-meta">{whenLabel(key.when)}</span>
                      </span>
                      <span className="menu-key-where">
                        {endingSummary(key?.ending, lines)}
                      </span>
                      <span aria-hidden="true" />
                    </div>
                    <ProblemList
                      problems={feedbackForKey(problems, key.digit)}
                      warnings={feedbackForKey(warnings, key.digit)}
                    />
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <p className="quiet">No keys yet.</p>
          )}
        </div>
        <div className="menu-ro-row">
          <span className="quiet menu-label">When no key is pressed</span>
          <p>Goes to {lineName(lines, content?.silence?.lineId)}</p>
          <ProblemList
            problems={feedbackForKey(problems, "silence")}
            warnings={feedbackForKey(warnings, "silence")}
          />
        </div>
      </div>
    </Box>
  );
}
