// Actor-to-actor Center asks are limited to these small questions.
// View questions run where the records copy lives (site/function), never over
// an actor call, so an ask can never build or ship a snapshot.
// supervisionSweep is here because the hosted Sender's supervision sweeper runs
// on its own alarm with no site records copy and must see the newest Center
// state; its answer is trimmed to call id plus supervision entry id/state/
// started_at and pending supervision audit rows so it stays small.
export const SMALL_QUESTIONS = Object.freeze([
  "sendDeps",
  "pendingHistory",
  "recordingPendingRows",
  "supervisionSweep",
]);

export const SMALL_ANSWER_BYTES = 20 * 1024;

const ALLOWED = new Set(SMALL_QUESTIONS);
const encoder = new TextEncoder();

export function isSmallQuestion(name) {
  return ALLOWED.has(String(name ?? ""));
}

export function answerBytes(value) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = "";
  }
  if (text === undefined) text = "null";
  return encoder.encode(text).length;
}

export function assertSmallQuestion(name) {
  const key = String(name ?? "");
  if (isSmallQuestion(key)) return key;
  throw Object.assign(
    new Error(`question ${key || "(none)"} is not a small actor question`),
    {
      code: "CENTER_QUESTION_FORBIDDEN",
      status: 403,
    },
  );
}

export function assertSmallAnswer(name, value) {
  const key = assertSmallQuestion(name);
  const bytes = answerBytes(value);
  if (bytes > SMALL_ANSWER_BYTES) {
    throw Object.assign(
      new Error(`question ${key} answer is ${bytes} bytes; limit is ${SMALL_ANSWER_BYTES}`),
      {
        code: "CENTER_ANSWER_TOO_LARGE",
        status: 413,
        bytes,
        limit: SMALL_ANSWER_BYTES,
      },
    );
  }
  return value;
}
