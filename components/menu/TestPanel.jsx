"use client";
import { useEffect, useRef, useState } from "react";
import { tryMenu } from "../../lib/menus.mjs";
import { Box } from "../workspace/Kit";
import TestTrail from "./TestTrail";
import { contentFingerprint } from "./model.mjs";

const KEYPAD = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"];

function trailFor(content, presses) {
  try {
    const result = tryMenu(content, presses);
    return { trail: Array.isArray(result) ? result : [], failure: "" };
  } catch {
    return {
      trail: [],
      failure: "The menu cannot be tried while it has problems. Fix the problems first.",
    };
  }
}

export default function TestPanel({ content, lines = [] }) {
  const [presses, setPresses] = useState([]);
  const seen = useRef(contentFingerprint(content));

  useEffect(() => {
    const next = contentFingerprint(content);
    if (seen.current !== next) {
      seen.current = next;
      setPresses([]);
    }
  }, [content]);

  const { trail, failure } = trailFor(content, presses);
  const ended = trail.some((step) => step?.who === "end");

  function press(value) {
    if (ended) return;
    setPresses((current) => [...current, value]);
  }

  return (
    <Box title="Try it">
      <p className="quiet menu-test-hint">
        Press a key or choose Say nothing to see what the caller hears next and where the call
        ends. Nothing is dialed and no phone rings.
      </p>
      <div className="menu-test-controls">
        <div className="menu-test-keys" role="group" aria-label="Test keypad">
          {KEYPAD.map((digit) => (
            <button
              key={digit}
              type="button"
              disabled={ended}
              onClick={() => press(digit)}
              aria-label={`Press ${digit}`}
            >
              {digit}
            </button>
          ))}
        </div>
        <div className="line menu-test-actions">
          <button type="button" disabled={ended} onClick={() => press(null)}>
            Say nothing
          </button>
          {presses.length > 0 && (
            <button type="button" className="rowlink" onClick={() => setPresses([])}>
              Start over
            </button>
          )}
        </div>
      </div>
      {presses.length > 0 ? (
        <div className="menu-test-trail" aria-live="polite">
          <TestTrail trail={trail} lines={lines} failure={failure} />
        </div>
      ) : null}
    </Box>
  );
}
