"use client";
import { useId } from "react";
import { menuWords } from "../../lib/menus.mjs";
import { PAUSE_LINE, lineName } from "./model.mjs";

function safeWords(content) {
  try {
    const words = menuWords(content);
    return {
      first: String(words?.first ?? ""),
      rest: String(words?.rest ?? ""),
    };
  } catch {
    return { first: String(content?.greeting ?? ""), rest: "" };
  }
}

export default function CallerScript({ content, lines = [], editable = false }) {
  const id = useId();
  const words = safeWords(content);
  return (
    <section className="section" aria-labelledby={id}>
      <div className="between section-head">
        <h2 id={id}>What callers hear</h2>
      </div>
      <p className="menu-message">
        {words.first || <span className="quiet">No greeting yet</span>}
      </p>
      {words.rest ? (
        <>
          <p className="menu-pause-line">{PAUSE_LINE}</p>
          <p className="menu-message">{words.rest}</p>
        </>
      ) : null}
      <p className="menu-silence">
        No key pressed: goes to{" "}
        <strong>{lineName(lines, content?.silence?.lineId)}</strong>
      </p>
      <p className="quiet menu-message-hint">
        {editable ? "Updates as you type. " : ""}A wrong key says “That was not a valid choice.”
        {" "}once and repeats the choices.
      </p>
    </section>
  );
}
