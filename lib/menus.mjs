// Phone menu content and wording. Pure: no storage, network, timers, clock,
// process or Node imports; the browser imports this too.
import { findLikelyPhi } from "./phi-guard.mjs";

const DEFAULT_QUEUE_MAP = { "1": "q_intake", "2": "q_referral", "3": "q_triage" };
const MAX_KEYS = 8;
const MAX_GREETING = 300;
const MAX_WORDS = 80;
const MAX_MESSAGE = 500;
const MAX_SSML = 3000;
const TIDY_MAX_KEYS = 12;
const TIDY_MAX_BYTES = 20 * 1024;
const PAUSE = `<break time="4s"/>`;

const QUEUE_FALLBACK_LABELS = {
  q_intake: "general support",
  q_referral: "billing",
  q_triage: "tier 2 triage",
};

function openingLine({ greeting, organizationName }) {
  const custom = String(greeting ?? "").trim();
  if (custom) return custom;
  const name = String(organizationName ?? "Contact Center").trim() || "Contact Center";
  return `Thank you for calling ${name}.`;
}

function queueChoiceLabel(queueId, queues) {
  const found = Array.isArray(queues)
    ? queues.find((queue) => queue && queue.id === queueId)
    : null;
  const raw = String(found?.name ?? QUEUE_FALLBACK_LABELS[queueId] ?? "").trim();
  if (!raw) return "";
  return raw.toLowerCase();
}

// Today's number settings as menu content.
export function startingMenu({ route, queues, organizationName, brandGreeting } = {}) {
  const map =
    route?.queue_map && typeof route.queue_map === "object" && Object.keys(route.queue_map).length
      ? route.queue_map
      : DEFAULT_QUEUE_MAP;
  const defaultQueueId =
    route?.default_queue || (Array.isArray(queues) ? queues[0]?.id : null) || "q_intake";
  const greeting = openingLine({
    greeting: route?.greeting || brandGreeting || null,
    organizationName,
  });
  const prompt = String(route?.menu_prompt ?? "").trim();

  const extras = Object.entries(map)
    .filter(([digit]) => String(digit) !== "1" && String(digit) !== "4")
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([digit, queueId]) => ({
      digit: String(digit),
      queueId,
      label: queueChoiceLabel(queueId, queues),
    }));
  const spokenExtras = extras.filter((item) => item.label);

  const keys = [
    {
      digit: "1",
      words: "to speak with someone",
      when: "first",
      ending: { kind: "line", lineId: map["1"] ?? defaultQueueId },
    },
    ...extras.map((item) => ({
      digit: item.digit,
      words: item.label ? `for ${item.label}` : "",
      when: item.label ? "later" : "silent",
      ending: { kind: "line", lineId: item.queueId },
    })),
    {
      digit: "4",
      words: "to request a callback",
      when: spokenExtras.length > 0 ? "later" : "silent",
      ending: { kind: "callback", lineId: defaultQueueId },
    },
  ];

  return {
    greeting,
    keys,
    silence: { lineId: defaultQueueId },
    ...(prompt ? { exactWords: prompt } : {}),
  };
}

function readOut(keys) {
  return (Array.isArray(keys) ? keys : []).filter(
    (key) => key && String(key.words ?? "").trim() !== "",
  );
}

function groupSentence(keys) {
  const items = readOut(keys);
  if (items.length === 0) return "";
  const parts = items.map(
    (key, index) => `${index === 0 ? "Press " : ""}${key.digit} ${String(key.words).trim()}`,
  );
  if (parts.length === 1) return `${parts[0]}.`;
  return `${parts.slice(0, -1).join(", ")}, or ${parts[parts.length - 1]}.`;
}

// Spoken words built from the content: greeting + first group, pause, later group.
export function menuWords(content) {
  const exact = String(content?.exactWords ?? "").trim();
  if (exact) return { first: exact, rest: "", choices: exact };

  const greeting = String(content?.greeting ?? "").trim();
  const keys = Array.isArray(content?.keys) ? content.keys : [];
  const firstKeys = keys.filter((key) => key?.when === "first");
  const laterKeys = keys.filter((key) => key?.when === "later");
  const firstSentence = groupSentence(firstKeys);
  const laterSentence = groupSentence(laterKeys);
  const first = [greeting, firstSentence].filter(Boolean).join(" ");
  const rest = laterSentence ? `${laterSentence} Or stay on the line.` : "";
  const choices = rest || firstSentence || first;
  return { first, rest, choices };
}

export function escapeSsml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// One spoken message: optional first part, 4 s pause, rest.
export function speakSsml(first, rest = "") {
  const tail = String(rest ?? "").trim();
  return `<speak>${escapeSsml(first)}${tail ? `${PAUSE}${escapeSsml(tail)}` : ""}</speak>`;
}

export function menuSsml(content, { afterHoursMessage = null } = {}) {
  const { first, rest } = menuWords(content);
  const prefix = String(afterHoursMessage ?? "").trim();
  return speakSsml(prefix ? `${prefix} ${first}` : first, rest);
}

function problem(code, key, message) {
  return { code, key, message };
}

function textProblem(problems, text, key, label) {
  const kinds = findLikelyPhi(text);
  if (kinds.length === 0) return;
  problems.push(
    problem(
      "personal_details",
      key,
      `Remove personal details like phone numbers, emails or record numbers from ${label}.`,
    ),
  );
}

// What stops a menu being published or heard by a caller, and what is worth
// saying without blocking. `lines` is [{id, name, hasStaff, afterHoursMessage}].
/// When lines is omitted, line checks are skipped (used by the on-screen try-out).
export function checkMenu(content, { lines } = {}) {
  const problems = [];
  const warnings = [];
  const source = content && typeof content === "object" ? content : {};
  const lineList = Array.isArray(lines) ? lines : null;
  const lineById = new Map((lineList ?? []).map((line) => [line?.id, line]));

  const greeting = String(source.greeting ?? "").trim();
  if (!greeting) {
    problems.push(problem("greeting_empty", "greeting", "Write a greeting callers hear first."));
  } else if (greeting.length > MAX_GREETING) {
    problems.push(
      problem(
        "greeting_too_long",
        "greeting",
        `Keep the greeting to ${MAX_GREETING} characters or fewer.`,
      ),
    );
  }
  textProblem(problems, greeting, "greeting", "the greeting");

  const exactWords = String(source.exactWords ?? "").trim();
  if (exactWords) textProblem(problems, exactWords, "exactWords", "the old typed prompt");

  const keys = Array.isArray(source.keys) ? source.keys : [];
  if (keys.length === 0) {
    problems.push(problem("no_keys", null, "Add at least one key for callers to press."));
  } else if (keys.length > MAX_KEYS) {
    problems.push(
      problem("too_many_keys", null, `A menu can have at most ${MAX_KEYS} keys.`),
    );
  }

  const used = new Set();
  let readOut = 0;
  for (const key of keys) {
    const digit = String(key?.digit ?? "").trim();
    const label = /^\d$/.test(digit) ? `Key ${digit}` : "Each key";
    if (!/^\d$/.test(digit)) {
      problems.push(
        problem("bad_digit", digit || null, "Each key needs one digit from 0 to 9."),
      );
    } else if (used.has(digit)) {
      problems.push(problem("duplicate_digit", digit, `Key ${digit} is used twice.`));
    }
    if (digit) used.add(digit);

    const when = key?.when === undefined || key?.when === null ? "later" : String(key.when).trim();
    if (when !== "first" && when !== "later" && when !== "silent") {
      problems.push(
        problem(
          "bad_when",
          digit || null,
          `${label} must be read out first, later, or not at all (silent).`,
        ),
      );
    }
    const words = String(key?.words ?? "").trim();
    if (when === "silent") {
      // Works without being read out; empty words are expected.
    } else {
      readOut += 1;
      if (!words) {
        problems.push(problem("words_empty", digit || null, `${label} needs words to read out.`));
      } else if (words.length > MAX_WORDS) {
        problems.push(
          problem(
            "words_too_long",
            digit || null,
            `Keep ${label.toLowerCase()}'s words to ${MAX_WORDS} characters or fewer.`,
          ),
        );
      }
    }
    textProblem(problems, words, digit || null, `${label.toLowerCase()}'s words`);

    const ending = key?.ending ?? {};
    const kind = ending.kind ?? "line";
    if (kind === "message") {
      const text = String(ending.text ?? "").trim();
      if (!text) {
        problems.push(
          problem("message_empty", digit || null, `${label} needs a message to say.`),
        );
      } else if (text.length > MAX_MESSAGE) {
        problems.push(
          problem(
            "message_too_long",
            digit || null,
            `Keep ${label.toLowerCase()}'s message to ${MAX_MESSAGE} characters or fewer.`,
          ),
        );
      }
      textProblem(problems, text, digit || null, `${label.toLowerCase()}'s message`);
    } else if (kind === "line" || kind === "callback") {
      const lineId = String(ending.lineId ?? "").trim();
      if (!lineId) {
        problems.push(
          problem("line_missing", digit || null, `${label} needs a line.`),
        );
      } else if (lineList) {
        const line = lineById.get(lineId);
        if (!line) {
          problems.push(
            problem(
              "line_unknown",
              digit || null,
              `${label} goes to a line that is no longer there. Choose another line.`,
            ),
          );
        } else if (line.hasStaff === false) {
          warnings.push(
            problem(
              "no_staff",
              digit || null,
              `Nobody has the skill for ${line.name || "that line"}.`,
            ),
          );
        }
      }
    } else {
      problems.push(
        problem("bad_ending", digit || null, `${label} does not say where it leads.`),
      );
    }
  }

  if (keys.length > 0 && readOut === 0 && !exactWords) {
    problems.push(
      problem("no_readout", null, "At least one key needs words callers hear."),
    );
  }

  const silenceLineId = String(source.silence?.lineId ?? "").trim();
  let silenceLine = null;
  if (!silenceLineId) {
    problems.push(
      problem("silence_line", "silence", "Choose a line for callers who press nothing."),
    );
  } else if (lineList) {
    const line = lineById.get(silenceLineId);
    silenceLine = line ?? null;
    if (!line) {
      problems.push(
        problem(
          "line_unknown",
          "silence",
          "The line for callers who press nothing is no longer there. Choose another line.",
        ),
      );
    } else if (line.hasStaff === false) {
      warnings.push(
        problem(
          "no_staff",
          "silence",
          `Nobody has the skill for ${line.name || "that line"}.`,
        ),
      );
    }
  }

  // The silence line's after-hours words play in front of the menu, so any
  // key they name must be on the menu and do what the words say.
  const afterHours = String(silenceLine?.afterHoursMessage ?? "").trim();
  if (afterHours) {
    const mentioned = new Set();
    for (const match of afterHours.matchAll(/press\s+(?:key\s+)?(\d)([^.,;!?]*)/gi)) {
      const digit = match[1];
      if (mentioned.has(digit)) continue;
      mentioned.add(digit);
      const saysCallback = /callback/i.test(match[2] ?? "");
      const key = keys.find((item) => String(item?.digit ?? "").trim() === digit);
      if (!key) {
        warnings.push(
          problem(
            "after_hours_key",
            "silence",
            saysCallback
              ? `Outside opening hours callers are told to press ${digit} for a callback, but key ${digit} doesn't do that.`
              : `Outside opening hours callers are told to press ${digit}, but key ${digit} isn't in the menu.`,
          ),
        );
      } else if (saysCallback && (key?.ending?.kind ?? "line") !== "callback") {
        warnings.push(
          problem(
            "after_hours_key",
            "silence",
            `Outside opening hours callers are told to press ${digit} for a callback, but key ${digit} doesn't do that.`,
          ),
        );
      }
    }
  }

  // Telnyx speaks the menu as one SSML message of at most 3,000 characters,
  // with the longest after-hours message in front when the line is closed.
  const longestAfterHours = (lineList ?? [])
    .map((line) => String(line?.afterHoursMessage ?? "").trim())
    .reduce((longest, text) => (text.length > longest.length ? text : longest), "");
  if (menuSsml(source, { afterHoursMessage: longestAfterHours }).length > MAX_SSML) {
    problems.push(
      problem(
        "too_long",
        null,
        "This menu is too long for the phone system to say in one message. Shorten the greeting or key words.",
      ),
    );
  }

  return { problems, warnings };
}

function menuShapeError(message, code = "BAD_MENU_SHAPE") {
  return Object.assign(new Error(message), { code });
}

function plainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function tidyText(value, label) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw menuShapeError(`${label} must be text.`);
  return value.trim();
}

function tidyDigit(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0 || value > 9) {
      throw menuShapeError("Each key's digit must be one digit from 0 to 9.");
    }
    return String(value);
  }
  if (typeof value !== "string") throw menuShapeError("Each key's digit must be text.");
  return value.trim();
}

function tidyEnding(value, label) {
  if (value === undefined || value === null) return { kind: "line", lineId: "" };
  if (!plainObject(value)) throw menuShapeError(`${label} does not say where it leads.`);
  const kind = value.kind === undefined || value.kind === null ? "line" : String(value.kind).trim();
  if (kind === "message") return { kind, text: tidyText(value.text, `${label}'s message`) };
  if (kind === "line" || kind === "callback") {
    return { kind, lineId: tidyText(value.lineId, `${label}'s line`) };
  }
  return { kind };
}

// Keeps a saved draft or old version to the agreed fields and a sane size.
// exactWords belongs only to the starting menu and is never kept on a draft.
export function tidyMenu(content) {
  if (!plainObject(content)) throw menuShapeError("Menu content must be an object.");
  if (!Array.isArray(content.keys)) throw menuShapeError("Menu content needs a list of keys.");
  if (content.keys.length > TIDY_MAX_KEYS) {
    throw menuShapeError(`A menu can have at most ${TIDY_MAX_KEYS} keys.`, "MENU_TOO_MANY_KEYS");
  }
  const greeting = tidyText(content.greeting, "The greeting");
  const keys = content.keys.map((key, index) => {
    if (!plainObject(key)) throw menuShapeError(`Key ${index + 1} is not a valid key.`);
    const digit = tidyDigit(key.digit);
    const label = `Key ${digit || index + 1}`;
    const rawWhen = key.when;
    let when = "later";
    if (rawWhen !== undefined && rawWhen !== null) {
      if (typeof rawWhen !== "string") throw menuShapeError(`${label}'s place must be text.`);
      when = rawWhen.trim();
    }
    return {
      digit,
      words: tidyText(key.words, `${label}'s words`),
      when,
      ending: tidyEnding(key.ending, label),
    };
  });
  if (content.silence !== undefined && content.silence !== null && !plainObject(content.silence)) {
    throw menuShapeError("The line for callers who press nothing is not valid.");
  }
  const silence = { lineId: tidyText(content.silence?.lineId, "The silence line") };
  const tidy = { greeting, keys, silence };
  const bytes = new TextEncoder().encode(JSON.stringify(tidy)).length;
  if (bytes > TIDY_MAX_BYTES) {
    throw menuShapeError("This menu is too large to save (limit 20 KB).", "MENU_TOO_BIG");
  }
  return tidy;
}

// The one decision for a pressed key, a wrong key or silence. `wrongBefore`
// says the caller already heard the one "not a valid choice" repeat.
export function pressKey(content, { digit, wrongBefore = false } = {}) {
  const raw = digit == null ? "" : String(digit).trim();
  const keys = Array.isArray(content?.keys) ? content.keys : [];
  const silenceEnding = {
    kind: "line",
    lineId: String(content?.silence?.lineId ?? ""),
  };
  if (!raw) return { kind: "go", ending: silenceEnding, by: "silence" };
  const key = keys.find((item) => String(item?.digit ?? "") === raw);
  if (key) return { kind: "go", ending: key.ending, by: raw };
  if (!wrongBefore) return { kind: "repeat" };
  return { kind: "go", ending: silenceEnding, by: raw };
}

// The on-screen try-out: what the caller hears and where the call ends, built
// from the same words, checks and key decision as real calls.
export function tryMenu(content, presses = []) {
  const { problems } = checkMenu(content);
  if (problems.length > 0) {
    throw new Error("The menu cannot be tried while it has problems.");
  }
  const words = menuWords(content);
  const trail = [{ who: "menu", text: words.first }];
  if (words.rest) trail.push({ who: "menu", text: words.rest });
  let wrongBefore = false;
  for (const press of Array.isArray(presses) ? presses : []) {
    const digit = press == null ? null : String(press).trim() || null;
    trail.push({ who: "caller", text: digit });
    const step = pressKey(content, { digit, wrongBefore });
    if (step.kind === "repeat") {
      trail.push({ who: "menu", text: `That was not a valid choice. ${words.choices}` });
      wrongBefore = true;
      continue;
    }
    trail.push({ who: "end", ending: step.ending });
    break;
  }
  return trail;
}
