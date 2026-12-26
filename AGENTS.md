# Contact Center contributor rules

This repository is a public Telnyx Voice API contact-center template. Staff take calls in the browser. Call audio uses Voice API media streaming and a StatefulActor audio relay. It is not a compliance certification.

## Ground truth

- Framework: Next.js 16 App Router (JS/JSX), React 19, Tailwind 4, `node:sqlite` locally, Telnyx Edge SQLDB when hosted. No TypeScript in the console. No Postgres. Read `node_modules/next/dist/docs/` before using Next APIs.
- Keep server logic in `lib/`, routes in `app/api/`, UI in `components/`, SQL in `migrations/`, tests in `tests/`, the audio relay in `relay/`, and pack/live-check scripts in `scripts/`.
- Practice mode needs no Telnyx secrets. Use fictional people and reserved 555 numbers only.

## Audio architecture — do not change it

Live call audio runs:

1. The caller reaches a Telnyx number attached to a Call Control application.
2. The console answers or queues the call and asks Telnyx to stream bidirectional PCMU audio.
3. The StatefulActor audio relay mixes those frames and forwards them to the staff browser over WebSocket.
4. The browser captures the microphone with `getUserMedia`, encodes 20 ms PCMU frames, and plays received frames through an AudioWorklet.

Never add WebRTC, `@telnyx/webrtc`, `@telnyx/rtc-sipjs`, `sip.js`, `RTCPeerConnection`, a WebRTC calling client, staff phone numbers as the audio path, or a self-hosted media server. Keep `tests/no-webrtc.test.mjs` passing and never weaken it.

The incoming-call ringer is a separate local `<audio>` alert. It is not call audio.

## Product scope

Keep the core voice contact center working:

- IVR and queues
- Voice API media streaming and the audio relay
- Incoming answer, hold, mute, keypad, hang up
- Blind queue transfers (`send_straight` to lines)
- Warm transfers (`talk_first` / `bring_in`)
- Busy-line hold music
- Call recording
- History and reports
- Per-person auth and capability-based access
- Supervision refusal unless `CC_SUPERVISION` is exactly `1`

Access checks use permissions, never role names.

Staff-facing screens use plain words. Do not put plumbing terms such as API, webhook, key, token, or actor on those screens.

## Hard safety rules

1. Do not push, deploy, merge to `main`, force-push, or run `telnyx-edge ship` unless the owner explicitly approves it.
2. Never print, log, commit, or read `.env` into model context. Never write secrets or real customer data into source, logs, docs, or UI.
3. Synthetic/fictional data only. Never call the app HIPAA-compliant. Never claim a vendor BAA covers this application, a computer, a browser, or a carrier hop.
4. Do not delete or weaken a test to make it pass. If a test asserts wrong behavior, replace it with a correct one and record why.
5. Supervision stays refused unless `CC_SUPERVISION=1`. Do not loosen that guard.

## Verification

Run `npm run verify` before reporting work complete. That command runs the full test suite, sign-in and switches-off suites, relay tests, relay typecheck, and the production build. Demo mode must work with no Telnyx secrets.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
