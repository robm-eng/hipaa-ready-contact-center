// A phone number cannot start inside a word or an id such as a call UUID or
// timestamp id; those can carry ten-digit runs that are not phone numbers.
const PHONE_RE = /(?<![A-Za-z0-9_])(?:\+?1[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}\b/g;
const E164_RE = /\+\d{8,15}\b/g;
const SIP_RE = /sip:[^\s"'<>]+/gi;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;

const SENSITIVE_KEYS = new Set([
  "from",
  "to",
  "from_number",
  "to_number",
  "caller_number",
  "destination_number",
  "caller_label",
  "display_name",
  "name",
  "patient_name",
  "notes",
  "wrap_notes",
  "reason",
  "endpoint_value",
  "pstn_endpoint",
  "sip_endpoint",
  "media_url",
  "original_media_url",
  "phone",
  "phone_number",
  "digits",
  "body",
  "text",
  "message",
  "message_body",
  "contact_number",
  "assigned_number",
  "patient_label",
  "patientLabel",
  "patientNumber",
  "phoneNumber",
  "template_body",
  "password",
  "username",
  "user_name",
  "sip_username",
  "sipUsername",
  "sip_password",
  "sipPassword",
  "authorizationPassword",
  "authorizationUsername",
  "authorization_password",
  "authorization_username",
  "credentials",
  "secret",
]);

export function redactText(value) {
  if (typeof value !== "string") return value;
  return value
    .replace(SIP_RE, "sip:[redacted]")
    .replace(EMAIL_RE, "[redacted-email]")
    .replace(E164_RE, "[redacted-phone]")
    .replace(PHONE_RE, "[redacted-phone]");
}

export function redactValue(value, key = "") {
  if (value == null) return value;
  if (typeof value === "string") {
    if (SENSITIVE_KEYS.has(key)) return "[redacted]";
    return redactText(value);
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, key));
  if (typeof value === "object") {
    const out = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      out[childKey] = redactValue(childValue, childKey);
    }
    return out;
  }
  return value;
}

export function assertNoPhi(serialized, samples) {
  const haystack = String(serialized);
  for (const sample of samples) {
    if (sample && haystack.includes(sample)) {
      throw new Error("PHI sample leaked into log output");
    }
  }
  return true;
}
