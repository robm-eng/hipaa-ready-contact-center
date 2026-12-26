# Compliance gaps and questions

This file records controls that exist in code, controls that are missing,
services that may not be eligible, and questions for Telnyx and legal. It is
not legal advice. **This application is not HIPAA compliant by itself.**
Practice mode and any hosted preview must use fictional data only.

## Confirmed controls in code

| Area | Control | Evidence |
| --- | --- | --- |
| Audio path | Telnyx Voice API media streaming plus a StatefulActor audio relay. No Telnyx WebRTC SDK and no SIP.js calling client. | `tests/no-webrtc.test.mjs` |
| Sign-in | Shared operator gate fails closed without `CC_OPERATOR_PASSWORD` on non-local hosts. Per-person accounts turn on with `CC_PERSON_LOGIN=1`. | `lib/operator-gate.mjs`, `lib/auth.mjs` |
| Access | Screens and actions check permissions, not role names. | `lib/access.mjs` |
| Webhooks | Live mode fails closed when `TELNYX_PUBLIC_KEY` is missing or a signature is bad. Duplicate event ids are ignored. | `lib/signature.mjs`, `tests/signature.test.mjs` |
| Supervision | Listening, coaching, and joining stay refused unless `CC_SUPERVISION` is exactly `1`. | `lib/access.mjs`, `lib/center/supervision.mjs`, `tests/supervision-switch.test.mjs` |
| Logging | Obvious secrets and phone numbers are redacted in logs. | `lib/redact.mjs`, `lib/logger.mjs` |
| Recording | Off by default. Playback requires a signed-in person with recording permission. Retention can purge expired recordings. | `lib/recording/` |
| Practice data | Demo mode uses fictional people and reserved 555 numbers. | `lib/seed-data.mjs` |

## Missing controls and open risks

| Gap | Why it matters |
| --- | --- |
| Telnyx Compute / Edge is not covered by a BAA without a signed Compute Services addendum. | A hosted deploy of this app is not a covered environment until that addendum exists. Keep hosted previews on fictional data. |
| No customer-managed KMS program is built in. | Recordings and database files need encryption at rest, key separation, and access control that this repo does not finish by itself. |
| Ordinary PSTN hops leave the Telnyx network. | A call to a normal phone is not end-to-end encrypted. The Telnyx BAA does not cover this application, a laptop, a browser, or a carrier hop. |
| Email and web chat eligibility is not confirmed. | Those channels stay behind off-by-default flags with PHI disabled until written confirmation exists. |
| Automated tests are not a live or legal review. | A green suite does not prove carrier audio, hosted cold start, or organizational HIPAA compliance. |

## Possibly ineligible services

| Service | Handling in this app |
| --- | --- |
| Telnyx WebRTC | Not used. |
| Video, WhatsApp, non-U.S. messaging | Not part of the product path. |
| Email and web chat | Built only behind flags, with PHI disabled. |
| Third-party AI or transcription | AI assistants accept Telnyx-hosted engines only, and stay off by default. |

## Questions for Telnyx and legal

1. Will Telnyx confirm in writing that the Voice API media-streaming path used here is covered when the account is configured to the HIPAA guide?
2. What is required to sign the Compute Services addendum before any PHI is stored on Edge?
3. Are email and web chat eligible under the BAA when configured to the guide?
4. What key-management, retention, and audit-log rules does counsel require before any real patient data is used?

See also the HIPAA section in `README.md`.
