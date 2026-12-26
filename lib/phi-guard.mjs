// Best-effort PHI pattern detection for configuration and PHI-disabled
// channels. This is a guardrail, not a certification: it catches obvious
// phone numbers, emails, SSNs and record-number patterns and refuses them.
const PATTERNS = [
  { kind: "phone", regex: /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/ },
  { kind: "email", regex: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i },
  { kind: "ssn", regex: /\b\d{3}-\d{2}-\d{4}\b/ },
  { kind: "mrn", regex: /\b(?:MRN|medical record|patient id)\s*[:#-]?\s*[A-Z0-9-]{4,}\b/i },
  { kind: "dob", regex: /\b(?:DOB|date of birth)\s*[:#-]?\s*\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/i },
];

export function findLikelyPhi(text) {
  const value = String(text ?? "");
  if (!value.trim()) return [];
  const kinds = new Set();
  for (const { kind, regex } of PATTERNS) {
    if (regex.test(value)) kinds.add(kind);
  }
  return [...kinds];
}

export function containsLikelyPhi(text) {
  return findLikelyPhi(text).length > 0;
}

export function assertNoLikelyPhi(value, field = "content") {
  const kinds = findLikelyPhi(typeof value === "string" ? value : JSON.stringify(value ?? ""));
  if (kinds.length > 0) {
    throw Object.assign(
      new Error(`${field} appears to contain PHI (${kinds.join(", ")}). Remove it before continuing.`),
      { status: 400, code: "PHI_REJECTED", kinds },
    );
  }
}
