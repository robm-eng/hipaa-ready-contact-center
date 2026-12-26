import { redactValue } from "./redact.mjs";

function write(level, message, fields = {}) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    msg: typeof message === "string" ? message : "log",
    ...redactValue(fields),
  };
  const line = JSON.stringify(entry);
  if (level === "error") console.error(line);
  else console.log(line);
  return entry;
}

export const logger = {
  info(message, fields) {
    return write("info", message, fields);
  },
  warn(message, fields) {
    return write("warn", message, fields);
  },
  error(message, fields) {
    return write("error", message, fields);
  },
};
