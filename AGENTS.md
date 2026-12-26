# Contact Center Swarm Operating Rules

This repository is the Telnyx-native contact center. The authoritative master specification is `/path/to/OPENCODE_SWARM_PROMPT.md`. Read it before doing substantial work. If anything here conflicts with it, the swarm prompt wins.

## Ground truth

- Authoritative repo: `/path/to/contact-center`. Swarm integration branch: `swarm/integration`.
- Framework: Next.js 16 App Router (JS/JSX), React 19, Tailwind 4, `node:sqlite` locally, Telnyx Edge SQLDB when hosted. No TypeScript. Read `node_modules/next/dist/docs/` before using Next APIs.
- Keep server logic in `lib/`, API routes in `app/api/`, UI in `components/`, SQL in `migrations/`, tests in `tests/`, and swarm controller code in `tools/swarm/`.
- Old phase instructions and the retired Test Desk / `sip.js` build plan are archived under `docs/archive/stale-instructions/`. Do not follow them.

## Audio architecture — do not change it

The browser is a control screen only. Call audio runs caller -> Telnyx Voice API -> the agent's **external phone or SIP endpoint** (TLS + SRTP on SIP legs). Live calls are joined through a Telnyx conference.

Never add WebRTC, `@telnyx/webrtc`, `@telnyx/rtc-sipjs`, `sip.js`, `getUserMedia`, `RTCPeerConnection`, browser call audio, or a self-hosted media server. Keep `tests/no-webrtc.test.mjs` passing and never weaken it.

The only allowed browser sound is the incoming-call ringer: a plain `<audio>` element playing a small local alert sound. It is not call audio, never asks for the microphone, and must not use `AudioContext`.

## Full product scope

The owner chose the full product. Build each Phase 3 feature behind a server-side flag that is off by default, with backend, UI, permissions, tests, and failure handling. No placeholder buttons.

1. Recording with encrypted storage, authenticated playback, retention/deletion, pause/resume, consent announcement.
2. AI assistants and AI-to-human handoff with context.
3. Visual IVR builder: draft, validate, simulate, publish, roll back.
4. Supervisor listening, coaching and joining, multi-party conferencing.
5. Unified messaging in the agent workspace, reusing SMS code.
6. Web chat and email channels (PHI disabled; flag for written Telnyx confirmation).
7. Customer profile with full interaction history.
8. Reporting: service level, abandon rate, handle time, occupancy, export.
9. Onboarding and deployment guide with configuration checks.

Incoming calls must ring loudly and visibly on every page as specified in section 6 of the swarm prompt: looping local alert sound, Answer/Decline banner, flashing title, per-agent volume/mute/ringtone, Enable ringer prompt, Test ring, single-tab ringing, fast delivery, and a stop on every end condition.

## Hard safety rules

1. Do not push, deploy, merge to `main`, force-push, or run `telnyx-edge ship` unless the owner explicitly approves it.
2. No live calls, SMS, or faxes, and no Telnyx writes, until the owner opens the live-test gate at `cc-swarm/live-test.json`. Enforce it in code. Only a dedicated GET-only inventory runner may touch the Telnyx key before then, and never an LLM worker.
3. Never print, log, commit, or read `.env` into model context. Workers run with Telnyx environment variables removed. Never write secrets or real patient data into source, logs, docs, or UI.
4. Synthetic/fictional data only. Never call the app HIPAA-compliant. Never claim the Telnyx BAA covers this application, a computer, a SIP softphone, a mobile OS, or a carrier hop.
5. Do not stop/restart the running OpenCode service or touch other apps' ports. `3000` and `3010` are in use; leave `3011`, `3014`, and `3027` alone. New servers use `3100`–`3199`.
6. Do not delete or weaken a test to make it pass. If a test asserts wrong behavior, replace it with a correct one and record why.
7. Use only `litellm/*` models for swarm agents. No OpenAI, Codex, Moonshot direct, xAI, or metered Telnyx AI. No other agent frameworks or orchestration services.
8. Do not modify anything the swarm cannot prove it owns, and do not build on or delete `/path/to/contact-center-codex`.
9. Disable `telnyx` and `openclaw` MCP servers for all swarm agents through project config and permissions. Workers must never hold the Telnyx key.

## Healthcare constraints

- Telnyx WebRTC, video, WhatsApp, and non-U.S. messaging are excluded from BAA coverage. U.S. voice, SIP, fax, and phone numbers are eligible when configured as the Telnyx HIPAA guide requires. Calls are not encrypted end-to-end by default; use TLS and SRTP on SIP legs. Ordinary phone legs cross other carriers.
- AI and transcription only through engines Telnyx hosts itself. Set assistant `data_retention` off unless stored transcripts are needed. Keep PHI out of prompts, names, tags, logs, error messages, caller-ID name, connection names, and number labels.
- Recordings require encrypted storage, authenticated URLs, and managed retention. Never stream call media to third parties.
- Telnyx compute services are not covered without a signed addendum, so the hosted app stays on fictional data only.
- Email and chat have healthcare requirements in the guide but eligibility is not confirmed; build them with PHI disabled and flag for written Telnyx confirmation.
- Maintain `docs/COMPLIANCE_GAPS.md` with confirmed controls, missing controls, possibly ineligible services, and questions for Telnyx and legal.

## Swarm controller and workflow

- Controller/CLI/tests live in `tools/swarm/` on `swarm/integration`.
- Runtime state lives outside the repo at `/path/to/cc-swarm/` (`swarm.db` SQLite WAL, `logs/`, `evidence/`, `reports/`, `worktrees/`).
- One git worktree and branch per writing task, each with its own port (3100–3199) and `CC_LOCAL_DB_PATH`; no `.env` in task worktrees.
- 3 concurrent workers by default, at most 2 writing code. File/resource locks, hot-file exclusivity for `lib/call-engine.mjs` and `lib/runtime.mjs`, lease heartbeats, expiry/recovery, 3-attempt limit, and a circuit breaker are enforced by deterministic code — not an LLM.
- The six agents are `cc-orchestrator`, `cc-backend`, `cc-frontend`, `cc-reviewer`, `cc-qa`, and `cc-scout`. A task's reviewer must run on a different model than its author. Authors never mark their own tasks done; the controller does from evidence.
- CLI: `node tools/swarm/cli.mjs <start|stop|pause|resume|status|tasks|agents|audit|coverage|reconcile|report|costs|readiness>`. Dashboard: read-only `127.0.0.1:3199`. Report: `cc-swarm/reports/latest.md`.

## Verification and done

- A task is done only when its failing test now passes, the full suite and build pass, the real journey works, failure paths are tested, a different model reviewed it, test resources are cleaned up, and evidence is stored against the commit.
- Run `env -u TELNYX_API_KEY -u TELNYX_PUBLIC_KEY npm test` and `npm run build` before reporting a phase complete. Demo mode must work with no Telnyx secrets.
- Generate the coverage inventory from code/config, never by hand, with a row per number and per agent phone. Statuses: `NOT_TESTED RUNNING PASSED FAILED PARTIAL BLOCKED STALE NOT_APPLICABLE AWAITING_HUMAN_VERIFICATION`.
- Keep readiness stages separate: Development -> Automated tests passed -> AI-assisted passed -> Cleanup verified -> Production-equivalent passed -> Awaiting human -> Human accepted -> Demo ready -> Deployment ready. The controller calculates readiness from evidence.
- Check every UI screen at 1280x720, 1366x768, 1440x900, and 1920x1080 with real journeys in light and dark themes, and actually look at the screenshots (vision review). Automated axe scans alone are not enough. Accessibility target: WCAG 2.2 AA.
- Report to the owner in plain language: what works now, what is broken, what was never tested, and what only they can do. Ask only for owner-only items: live-test approval, real staff phone numbers, push/deploy approval, human audio/ringer checklist, and compliance/legal answers.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
