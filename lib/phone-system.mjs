// Plain status for the phone system on Setup. One pure function over facts the
// setup route already has; never reads env, the network, or error details.
export const DEFAULT_SUPPORT_CONTACT = "the person who installed this system";

export const PHONE_SYSTEM_MESSAGES = Object.freeze({
  working: "Working",
  practice: "Practice mode: no real calls",
  notWorking: "Not working: calls can't come in or go out",
  unknown: "Can't check the phone system right now. Calls may still work.",
  number: "Partly working: the number customers see isn't connected",
});

export function cleanSupportContact(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/, "")
    .slice(0, 120)
    .trim()
    .replace(/\.+$/, "");
}

function activeNumber(item) {
  return Boolean(item) && (!item.status || item.status === "active");
}

export function phoneSystemStatus(input = {}) {
  const {
    mode = "demo",
    keyRefused = false,
    lookupFailed = false,
    signatureEnforced = false,
    connectionId = "",
    fromNumber = "",
    applications = [],
    numbers = [],
    supportContact = "",
  } = input ?? {};

  if (mode !== "live") {
    return {
      status: "practice",
      message: PHONE_SYSTEM_MESSAGES.practice,
      contact: null,
    };
  }

  const contact =
    cleanSupportContact(supportContact) || DEFAULT_SUPPORT_CONTACT;
  const problem = (status, message) => ({ status, message, contact });

  if (keyRefused) {
    return problem("not_working", PHONE_SYSTEM_MESSAGES.notWorking);
  }
  if (lookupFailed) {
    return {
      status: "unknown",
      message: PHONE_SYSTEM_MESSAGES.unknown,
      contact: null,
    };
  }
  if (!signatureEnforced) {
    return problem("not_working", PHONE_SYSTEM_MESSAGES.notWorking);
  }

  const apps = Array.isArray(applications) ? applications : [];
  const app = connectionId
    ? apps.find((item) => item && item.id === connectionId)
    : null;
  if (!app || !String(app.webhook_event_url ?? "").trim()) {
    return problem("not_working", PHONE_SYSTEM_MESSAGES.notWorking);
  }

  const nums = Array.isArray(numbers) ? numbers : [];
  const num = fromNumber
    ? nums.find(
        (item) => activeNumber(item) && item.phone_number === fromNumber,
      )
    : null;
  if (!fromNumber) {
    return problem("not_working", PHONE_SYSTEM_MESSAGES.notWorking);
  }
  if (!num || !num.connection_id || num.connection_id !== connectionId) {
    return problem("partly_working", PHONE_SYSTEM_MESSAGES.number);
  }

  return {
    status: "working",
    message: PHONE_SYSTEM_MESSAGES.working,
    contact: null,
  };
}
