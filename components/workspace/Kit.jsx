import { useEffect, useState } from "react";
import { elapsed } from "./model.mjs";
import { lineColorOnInk } from "./line-colors.mjs";

// Icons appear only on call controls, where they speed up recognition.
const paths = {
  phone: "M4 3h4l2 5-3 2q2 5 7 7l2-3 5 2v4q0 2-4 1Q4 18 3 6q0-3 1-3z",
  transfer: "M4 6h16l-4-4m4 4-4 4M20 18H4l4-4m-4 4 4 4",
  mute: "M9 10V5a3 3 0 016 0v5a3 3 0 01-6 0M5 10a7 7 0 0014 0M12 17v4M9 21h6",
  hold: "M8 5v14m8-14v14",
  dial: "M5 5h1m6 0h1m6 0h1M5 12h1m6 0h1m6 0h1M5 19h1m6 0h1m6 0h1",
};
export function Icon({ name }) {
  if (!paths[name]) return null;
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={["dial", "hold"].includes(name) ? 3 : 2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
export function Timer({ start, end }) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (end) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [end]);
  return <time>{elapsed(start, end && Date.parse(end))}</time>;
}
export function Box({ title, action, children, className = "" }) {
  return (
    <section className={"section " + className}>
      <div className="between section-head">
        <h2>{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}
export function PageHead({ title, action = null, headingRef = null, id, className = "" }) {
  return (
    <div className={"page-head" + (className ? " " + className : "")}>
      <h1 ref={headingRef} tabIndex={-1} id={id}>
        {title}
      </h1>
      {action}
    </div>
  );
}
export function TableHead({ columns }) {
  return (
    <thead>
      <tr>
        {columns.map((column) => {
          const { label, className } =
            typeof column === "string" ? { label: column } : column;
          return (
            <th key={label} scope="col" className={className}>
              {label}
            </th>
          );
        })}
      </tr>
    </thead>
  );
}
export function Figure({ label, value, note = null }) {
  return (
    <>
      <span>{label}</span>
      <strong>{value}</strong>
      {note != null && <small>{note}</small>}
    </>
  );
}
// Plain text with a colored mark. tone: live, held, ringing, alert or empty.
export function State({ tone = "", children }) {
  return <span className={"state " + tone}>{children}</span>;
}
export function Badge({ children, warn = false }) {
  return <State tone={warn ? "held" : ""}>{children}</State>;
}
// A small color bar in the line's color, always beside the line's name.
export function LineTag({ name, color = "", className = "" }) {
  if (!name) return null;
  const ink = color ? lineColorOnInk(color) : "";
  const style = color
    ? { "--line-color": color, ...(ink ? { "--line-ink": ink } : {}) }
    : undefined;
  return (
    <span
      className={"linetag" + (className ? " " + className : "")}
      style={style}
    >
      {color && <span className="linetag-bar" aria-hidden="true" />}
      {name}
    </span>
  );
}
