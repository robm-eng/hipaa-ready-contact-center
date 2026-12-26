// Phone and SIP endpoint formatting helpers shared by the workspace and the
// parked evaluation screens. Staff audio always stays on an external phone or
// SIP endpoint; these helpers never open a microphone or register a browser phone.

import {
  SAMPLE_555_MESSAGE,
  SIP_ADDRESS_INVALID_MESSAGE,
} from "./refusal-messages.mjs";

export const SAMPLE_555_WARNING =
  "Replace the sample 555 number with a real phone before calling.";

export function isSample555(value) {
  return /^\+1(?:555\d{7}|\d{3}555\d{4})$/.test(String(value ?? "").trim());
}

export function isSampleEndpoint(value) {
  const raw = String(value ?? "").trim();
  if (isSample555(raw)) return true;
  return /^sip:[^\s]+@[^\s]*\.invalid(?:[;:?/]|$)/i.test(raw);
}

export function normalizePhoneInput(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (/^sip:/i.test(raw)) return raw;
  const digits = raw.replace(/[^\d]/g, "");
  if (!digits) return raw;
  if (raw.startsWith("+")) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return raw;
}

export function formatPhoneDisplay(value) {
  const raw = String(value ?? "").trim();
  const match = raw.match(/^\+1(\d{3})(\d{3})(\d{4})$/);
  if (!match) return raw;
  return `+1 (${match[1]}) ${match[2]}-${match[3]}`;
}

// Staff screens show a saved phone as a readable number. A desk phone stored
// as a calling address stays plain instead of showing the address itself.
export function formatStaffPhoneDisplay(value) {
  const raw = String(value ?? "").trim();
  if (!raw || /^sip:/i.test(raw)) return "";
  return formatPhoneDisplay(raw);
}

export function endpointForMode({ mode, endpoint }) {
  const value = String(endpoint ?? "").trim();
  if (mode === "live" && isSampleEndpoint(value)) return "";
  return value;
}

export function isRealEndpoint(value) {
  const raw = String(value ?? "").trim();
  if (/^sip:/i.test(raw)) return /^sip:[^\s]+$/i.test(raw);
  return /^\+[1-9]\d{7,14}$/.test(raw);
}

// The one normal US/Canada number rule shared by the server and the dial box.
// Accepts 10 digits or 11 digits starting with 1; refuses area codes that start
// with 0/1, N11 areas, 900/976 areas, and 976 exchanges.
export function isNormalUsDigits(digits) {
  const raw = String(digits ?? "");
  if (!/^\d+$/.test(raw)) return null;
  const national = raw.length === 11 && raw.startsWith("1") ? raw.slice(1) : raw;
  if (national.length !== 10) return null;
  const area = national.slice(0, 3);
  const exchange = national.slice(3, 6);
  if (
    area[0] < "2" ||
    area[0] > "9" ||
    area === "900" ||
    area === "976" ||
    area.slice(1) === "11"
  ) {
    return null;
  }
  if (exchange[0] < "2" || exchange[0] > "9" || exchange === "976") return null;
  return `+1${national}`;
}

const DIAL_SIP = /^sip:[\w.+-]+@[\w.-]+(?::\d+)?(?:;[\w=-]+)*$/i;
const DIAL_EMPTY =
  "Type a 10-digit US or Canada number. For other countries, start with + and the country code.";
const DIAL_NAME = "Choose a contact below, or type digits to call.";
const DIAL_LETTERS =
  "Use digits only in a phone number. Letters can't be dialed.";
const DIAL_AREA =
  "Area codes and the next three digits can't start with 0 or 1. Check the number again.";
const DIAL_NOT_NORMAL =
  "This number can't be dialed as a US or Canada number. Check the area code and next three digits.";
const DIAL_TOO_MANY_US =
  "Too many digits for a US or Canada number. Check the number, or start with + for another country.";
const DIAL_TOO_MANY_US_PLUS =
  "Too many digits for a US or Canada number. Enter 10 digits after +1.";
const DIAL_TOO_MANY =
  "Too many digits for a phone number. Use at most 15 digits with the country code.";
const DIAL_TOO_SHORT_US =
  "That number is too short. Enter all 10 digits of a US or Canada number.";
const DIAL_TOO_SHORT_FOREIGN =
  "That number is too short. A number outside the US and Canada needs at least 8 digits.";
const DIAL_COUNTRY_ZERO =
  "A country code can't start with 0. Check the number after + and try again.";
const DIAL_911 = "This phone can't call 911. Use a regular phone for emergencies.";
const DIAL_SIP_SAMPLE =
  "That's a made-up test address, so it can't be called here. Use a real one.";
const DIAL_PHONE_ONLY =
  "Enter a phone number. Only phone numbers can be used here.";
const WILL_SAY = {
  call: "Will call",
  transfer: "Will transfer to",
  callback: "Will call back",
};
const willSay = (intent, rest) =>
  `${WILL_SAY[intent] ?? WILL_SAY.call} ${rest}`;
const SHORT_CODES = new Set([
  "000",
  "112",
  "211",
  "311",
  "411",
  "511",
  "611",
  "711",
  "811",
  "911",
  "999",
]);

function cleanDialText(value) {
  return String(value ?? "")
    .replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, "")
    .replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .trim();
}

function splitExtension(text) {
  const value = text.trim();
  if (!value) return null;
  let match = value.match(
    /^(.*?)[\s,;]+(?:ext(?:n|ension)?\.?|x)\s*(\d+)\s*$/i,
  );
  if (!match)
    match = value.match(/^(.*?)(?:\bext(?:n|ension)?\.?)\s*(\d+)\s*$/i);
  if (!match) match = value.match(/^(.*?\d)\s*x\s*(\d+)\s*$/i);
  if (!match) {
    match = value.match(/^x\s*(\d+)\s*$/i);
    return match ? { main: "", ext: match[1] } : null;
  }
  return { main: (match[1] || "").trim(), ext: match[2] };
}

function isNanpNational(national) {
  return /^\d{10}$/.test(national) && Boolean(isNormalUsDigits(national));
}

// One set of US/Canada rules for both +1 and plain 10-digit typing. "national"
// is the ten digits after the country code 1.
function readNanp(national, { live, touched, prefix, tooMany, intent }) {
  const result = (value) => ({ ...value, prefix });
  if (
    national.length > 0 &&
    (/[01]/.test(national[0]) ||
      (national.length >= 4 && /[01]/.test(national[3])))
  ) {
    return result({ kind: "wrong", number: "", message: DIAL_AREA });
  }
  if (national.length > 10) {
    return result({ kind: "wrong", number: "", message: tooMany });
  }
  if (national.length >= 3) {
    const probe =
      national.length >= 10
        ? national
        : national + "2".repeat(10 - national.length);
    if (!isNormalUsDigits(probe)) {
      return result({ kind: "wrong", number: "", message: DIAL_NOT_NORMAL });
    }
  }
  if (national.length < 10) {
    if (touched)
      return result({ kind: "wrong", number: "", message: DIAL_TOO_SHORT_US });
    return result({
      kind: "partial",
      number: "",
      message: `${national.length} of 10 digits`,
    });
  }
  const number = normalizePhoneInput(national);
  if (live && isSampleEndpoint(number)) {
    return result({ kind: "wrong", number: "", message: SAMPLE_555_MESSAGE });
  }
  return result({
    kind: "ready",
    number,
    message: willSay(intent, formatPhoneDisplay(number)),
  });
}

// Reads one dial box into the exact number to dial, the one plain-language
// line under the box, and whether the quiet +1 prefix should show.
export function readDialInput(
  text,
  {
    live = false,
    touched = false,
    contactMatch = false,
    intent = "call",
    phoneOnly = false,
  } = {},
) {
  const cleaned = cleanDialText(text);
  if (!cleaned) {
    return {
      kind: "empty",
      number: "",
      message: DIAL_EMPTY,
      prefix: true,
    };
  }
  if (contactMatch) {
    return {
      kind: "name",
      number: "",
      message: DIAL_NAME,
      prefix: false,
    };
  }
  if (/^sip:/i.test(cleaned)) {
    if (phoneOnly) {
      return {
        kind: "wrong",
        number: "",
        message: DIAL_PHONE_ONLY,
        prefix: false,
      };
    }
    if (!DIAL_SIP.test(cleaned)) {
      return {
        kind: "wrong",
        number: "",
        message: SIP_ADDRESS_INVALID_MESSAGE,
        prefix: false,
      };
    }
    if (live && isSampleEndpoint(cleaned)) {
      return {
        kind: "wrong",
        number: "",
        message: DIAL_SIP_SAMPLE,
        prefix: false,
      };
    }
    return {
      kind: "ready",
      number: cleaned,
      message: willSay(intent, "this address"),
      prefix: false,
    };
  }

  const content = cleaned.replace(/^tel:/i, "").trim();
  if (!content) {
    return {
      kind: "empty",
      number: "",
      message: DIAL_EMPTY,
      prefix: true,
    };
  }

  const explicit =
    content.startsWith("+") ||
    content.startsWith("011") ||
    content.startsWith("0011") ||
    content.startsWith("001") ||
    content.startsWith("00");

  const extension = splitExtension(content);
  if (extension) {
    const main = extension.main
      ? readDialInput(extension.main, { live, intent, phoneOnly })
      : null;
    let display = "";
    let message = `Call the main number, then enter ${extension.ext} on the keypad during the call.`;
    let suggest = null;
    if (main?.kind === "ready") {
      display =
        /^\+1\d{10}$/.test(main.number)
          ? formatPhoneDisplay(main.number)
          : main.number;
      message = `Call the main number ${display}, then enter ${extension.ext} on the keypad during the call.`;
      suggest = {
        number: main.number,
        fill: display,
        text: `Use ${display}`,
      };
    }
    return {
      kind: "wrong",
      number: "",
      message,
      prefix: false,
      ...(suggest ? { suggest } : {}),
    };
  }

  const digits = content.replace(/\D/g, "");
  const hasLetters = /\p{L}/u.test(content);
  if (hasLetters) {
    if (!explicit && digits.length < 3) {
      return {
        kind: "name",
        number: "",
        message: DIAL_NAME,
        prefix: false,
      };
    }
    return {
      kind: "wrong",
      number: "",
      message: DIAL_LETTERS,
      prefix: false,
    };
  }

  if (/^[*#]/.test(content)) {
    return {
      kind: "wrong",
      number: "",
      message: `This phone can't call short codes like ${content}. Dial a full phone number instead.`,
      prefix: false,
    };
  }

  if (
    !explicit &&
    /^[0-9\s().-]+$/.test(content) &&
    SHORT_CODES.has(digits)
  ) {
    return {
      kind: "wrong",
      number: "",
      message:
        digits === "911"
          ? DIAL_911
          : `This phone can't call short codes like ${digits}. Dial a full phone number instead.`,
      prefix: false,
    };
  }

  if (explicit) {
    const result = (value) => ({ ...value, prefix: false });
    let body = content;
    if (body.startsWith("+")) body = body.slice(1);
    else if (body.startsWith("011")) body = body.slice(3);
    else if (body.startsWith("0011")) body = body.slice(4);
    else if (body.startsWith("001")) body = body.slice(3);
    else body = body.slice(2);
    body = body.replace(/\(\s*0\s*\)/g, " ").trim();
    const d = body.replace(/\D/g, "");
    if (!d) {
      return touched
        ? result({ kind: "wrong", number: "", message: DIAL_TOO_SHORT_FOREIGN })
        : result({
            kind: "partial",
            number: "",
            message: "Enter the number after +.",
          });
    }
    if (d.startsWith("0")) {
      return result({ kind: "wrong", number: "", message: DIAL_COUNTRY_ZERO });
    }
    if (d.startsWith("1")) {
      return readNanp(d.slice(1), {
        live,
        touched,
        prefix: false,
        tooMany: DIAL_TOO_MANY_US_PLUS,
        intent,
      });
    }
    if (d.length > 15) {
      return result({ kind: "wrong", number: "", message: DIAL_TOO_MANY });
    }
    if (d.length < 8) {
      return touched
        ? result({
            kind: "wrong",
            number: "",
            message: DIAL_TOO_SHORT_FOREIGN,
          })
        : result({
            kind: "partial",
            number: "",
            message: `${d.length} digits typed`,
          });
    }
    const number = normalizePhoneInput(`+${d}`);
    if (live && isSampleEndpoint(number)) {
      return result({ kind: "wrong", number: "", message: SAMPLE_555_MESSAGE });
    }
    if (d.length === 10 && isNanpNational(d)) {
      const suggested = normalizePhoneInput(d);
      const display = formatPhoneDisplay(suggested);
      return result({
        kind: "ready",
        number,
        message: `${willSay(intent, `${number}, outside the US and Canada`)}. Did you mean ${display}?`,
        suggest: {
          number: suggested,
          fill: display,
          text: `Use ${display}`,
        },
      });
    }
    return result({
      kind: "ready",
      number,
      message: willSay(intent, `${number}, outside the US and Canada`),
    });
  }

  const result = (value) => ({ ...value, prefix: true });
  if (!digits.length) {
    return touched
      ? result({ kind: "wrong", number: "", message: DIAL_TOO_SHORT_US })
      : result({ kind: "partial", number: "", message: "0 of 10 digits" });
  }
  // A lone 0 or 01 can still become 00 or 011 for another country.
  if (digits === "0" || digits === "01") {
    if (touched)
      return result({ kind: "wrong", number: "", message: DIAL_TOO_SHORT_US });
    return result({
      kind: "partial",
      number: "",
      message: `${digits.length} of 10 digits`,
    });
  }
  const national = digits.startsWith("1") ? digits.slice(1) : digits;
  return readNanp(national, {
    live,
    touched,
    prefix: true,
    tooMany: DIAL_TOO_MANY_US,
    intent,
  });
}
