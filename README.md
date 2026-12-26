# Telnyx Voice Contact Center

Open-source browser contact center built on **Telnyx Voice API media streaming**, a **StatefulActor audio relay**, and a **Next.js web console**. Staff take calls in the browser. Call audio never uses the Telnyx WebRTC SDK, SIP.js, or a staff phone number.

This repository is a **reference template**. It is **not HIPAA compliant out of the box**. Read [HIPAA compliance and boundaries](#hipaa-compliance-and-boundaries) before any use with protected health information.

Default product name: **Contact Center**. Override it with `CONTACT_CENTER_NAME`.

## Architecture

```text
Caller (PSTN)
    |
    v
Telnyx Voice API  ---- Call Control events ---->  Next.js / Edge console
    |                                              (queues, IVR, transfers,
    |                                               staff screens, history)
    | media streaming (PCMU 8 kHz, 20 ms frames)
    v
StatefulActor audio relay
    |  rooms, mix, hold music, waiting music
    |  WebSocket to each signed-in browser
    v
Browser workspace
    microphone + playback worklet
    Answer / Hold / Transfer / Hang up
```

| Piece | Role |
| --- | --- |
| Telnyx Voice API | Answers the caller, runs the phone menu, starts bidirectional media streaming, and reports call events. |
| Audio relay (`relay/`) | Hosts StatefulActor rooms. Mixes caller and staff PCMU frames, plays waiting music, and forwards frames to the browser over WebSocket. |
| Next.js console (`app/`, `components/`, `lib/`) | Staff workspace, supervisor view, history, setup, and the Center state machine that routes queues and transfers. |
| Local SQLite / Edge SQLDB | Practice mode uses `node:sqlite`. Hosted mode uses Telnyx Edge SQLDB. There is no Postgres. |

Practice mode needs no Telnyx secrets. Live mode needs a Telnyx account, a Call Control application, a phone number, and the secrets listed below.

## What staff can do

| Screen | Purpose |
| --- | --- |
| **My work** | Incoming offers, Answer / Decline, hold, mute, keypad, transfer, hang up, wrap-up, click-to-call, callbacks. |
| **Supervisor** | Queue counts, staff presence, and live calls. Listening, coaching, and joining stay off unless `CC_SUPERVISION=1`. |
| **History** | Searchable call history, outcomes, and durations. |
| **Setup** | People, roles, lines, phone menu, the number customers see, recording, and the activity log. Each section appears only for people with the matching permission. |
| **Privacy** | Plain-language notice about recording, notes, and made-up data. |

Default lines: **General Support**, **Billing**, and **Tier 2 Triage**. Rename them in Setup.

Transfers (when `CC_TRANSFERS=1`):

- **Talk first** — warm transfer. The sender speaks with the target, then completes the handoff.
- **Send straight** — blind transfer. A transfer to another line rings an available agent assigned to that line. The sender is not offered the call back while another eligible agent is free. If nobody on the target line is free, the caller waits with hold music.

## Requirements

- Node.js 22.5 or newer
- npm
- For live calls: a Telnyx account, Voice API / Call Control application, and a phone number
- A modern browser with microphone permission (Chrome, Edge, or Safari)

## Local setup

```bash
npm ci
(cd relay && npm ci)
cp .env.example .env   # optional; practice mode works without it
npm run dev
```

Open <http://127.0.0.1:3000>. Practice mode uses made-up people, reserved 555 numbers, and no real calls.

```bash
npm run verify        # full suite, sign-in suite, switches-off suite, relay tests, typecheck, and production build
npm test              # full deterministic suite, Telnyx secrets unset
npm run test:signin   # same suite with person sign-in on
npm run test:off      # release switches off
npm run build
```

Never commit `.env`. Never put real patient data in this app until your organization has completed the legal, contractual, and hosting work in the HIPAA section.

### Practice walkthrough

1. Open **My work**. Click **Enable ringer** so incoming offers can play the local alert sound.
2. Start the phone and allow the microphone when the browser asks.
3. Place a practice call, click **Answer**, then try **Hold**, **Mute**, **Keypad**, and **Transfer**.
4. Hang up, choose an **Outcome**, and finish wrap-up.
5. Open **Supervisor**, **History**, **Setup**, and **Privacy**.

Practice state is stored in `.data/cc.sqlite` (gitignored). Override the path with `CC_LOCAL_DB_PATH`.

## Environment variables

Copy values from `.env.example`. Secrets stay on the server.

| Name | Purpose |
| --- | --- |
| `CONTACT_CENTER_NAME` | Display name in the console, default greeting, and hold message. Defaults to `Contact Center`. |
| `CC_OPERATOR_PASSWORD` | Shared login password. Required on any non-local host. The login gate fails closed without it. |
| `CC_SESSION_SECRET` | Signs session cookies. Set this in production. |
| `CC_PERSON_LOGIN` | `1` turns on per-person accounts. |
| `CC_TRANSFERS` | `1` turns on transfers. Off by default in the sample manifests. |
| `CC_BUSY_LINES` | `1` turns on busy-line queue rules. |
| `CC_CALLBACKS` | `1` turns on callbacks. |
| `CC_SUPERVISION` | Supervision stays off unless this is exactly `1`. Any other value refuses listening, coaching, and joining. |
| `CC_LOCAL_DB_PATH` | Local SQLite path. |
| `APP_PUBLIC_URL` | Public HTTPS address of the console. Telnyx events are posted under this origin. |
| `CENTER_URL` / `CENTER_RELAY_URL` | Public HTTPS address of the audio relay. |
| `CENTER_SECRET` | Shared secret between the console and the Center. |
| `SOFTPHONE_RELAY_SECRET` | Signs browser room access for the relay. |
| `TELNYX_API_KEY` | Turns on live mode. |
| `TELNYX_PUBLIC_KEY` | Ed25519 public key used to verify Telnyx event signatures. Live mode rejects unsigned events when this is missing. |
| `TELNYX_CONNECTION_ID` | Call Control application id. |
| `TELNYX_FROM_NUMBER` | Number customers dial and the outbound caller ID. |
| `CC_FEATURE_RECORDING` | Recording feature flag. Off by default. |
| `CC_FEATURE_AI_ASSISTANTS` | Telnyx-hosted AI assistants. Off by default. |
| `CC_FEATURE_UNIFIED_MESSAGING` | Unified messaging workspace. Off by default. |
| `CC_FEATURE_CHAT_EMAIL_CHANNELS` | Web chat and email. Off by default; PHI stays disabled. |
| `CC_FEATURE_CUSTOMER_PROFILE` | Customer profile and interaction history. Off by default. |
| `CC_FEATURE_ONBOARDING` | Onboarding and configuration checks. Off by default. |
| `CC_RECORDING_BUCKET` / `CC_RECORDING_REGION` / `CC_RECORDING_ENDPOINT` | Object storage for recordings. |
| `CC_SWARM_ROOT` | Optional swarm runtime directory. Defaults to `~/.cc-swarm`. |

Sample manifests in `func.toml` and `relay/telnyx.toml` use placeholder function ids, database ids, bucket names, and `example.com` addresses. Replace every placeholder before a real deploy.

## Telnyx setup

1. Create a Call Control application. Point its event URL at `https://YOUR-CONSOLE-HOST/api/telnyx/voice/webhook`.
2. Assign a phone number to that application.
3. Copy the account public key into `TELNYX_PUBLIC_KEY`.
4. Deploy the audio relay and set `CENTER_RELAY_URL` to its public HTTPS address.
5. Deploy the console with `APP_PUBLIC_URL` set to its public HTTPS address.
6. Sign in, create the first admin, add people, assign lines, and place a test call with fictional data.

Live Telnyx events need a publicly reachable HTTPS URL. Event handlers verify the Telnyx signature, reject unsigned live events when the public key is missing, and ignore duplicate event ids.

## Deploy on Telnyx Edge

The sample layout ships two Edge functions: the Next.js console (`func.toml`) and the audio relay (`relay/telnyx.toml`). Both share one SQLDB database.

```bash
npm run verify
# pack with scripts/pack-site.sh and scripts/pack-relay.sh, then ship with the Telnyx Edge CLI after you replace placeholder ids
```

`npm run build` writes a standalone server under `build/standalone`. Store secrets in the host secret store. Do not put them in git.

A fresh deploy can return 404 for a short time while the new revision starts. `/health` returns 200 when the console is ready.

## HIPAA compliance and boundaries

**This repository is not HIPAA compliant by itself.** Shipping the code, turning on login, or hosting it on Telnyx does not make an organization compliant. HIPAA compliance is an organizational program: contracts, policies, workforce controls, risk analysis, and legal review.

The notes below describe controls present in the code and work that remains outside the code. They are not legal advice.

### Controls implemented in the application

- Per-person sign-in when `CC_PERSON_LOGIN=1`, plus a shared operator gate that fails closed without `CC_OPERATOR_PASSWORD` on non-local hosts.
- Signed session cookies (`HttpOnly`, `SameSite=Lax`) and same-origin checks on cookie-mutating routes.
- Capability-based access: screens and actions check permissions, not role names.
- Telnyx Ed25519 signature verification for live events. Live mode fails closed when `TELNYX_PUBLIC_KEY` is missing.
- Log redaction for obvious secrets and phone numbers. The PHI guard refuses likely phone numbers, emails, SSNs, record numbers, and dates of birth in configuration text. That guard is a pattern check, not a certification.
- TLS / WSS for hosted HTTPS and browser audio sockets when the host is configured for HTTPS.
- Recording is off by default. When enabled, playback is limited to signed-in people with recording permission, and retention can purge expired recordings.
- Supervision (listen / coach / join) stays off unless `CC_SUPERVISION` is exactly `1`.
- Practice mode uses fictional data and reserved 555 numbers.

### What is not HIPAA compliant out of the box

An organization that wants to handle PHI must put the following in place. None of these are completed by cloning this repo:

- An executed BAA with Telnyx covering the Voice API services you actually use.
- BAAs with every hosting, storage, logging, transcription, email, and support vendor that can touch PHI.
- A signed Telnyx Compute / Edge addendum if PHI will run on Telnyx hosted compute. Until that exists, keep hosted previews on fictional data only.
- Encryption at rest and customer-managed keys (KMS / CMEK) for databases, recordings, backups, and logs. This app can write recordings to S3-compatible storage; it does not by itself provide a complete KMS program.
- Immutable or retained audit logs that meet your retention schedule, plus access reviews and workforce training.
- Endpoint controls for staff computers, browsers, headsets, and networks.
- Incident response, breach notification, backup, and disaster-recovery procedures.
- Independent security review and legal review of the full call path, including the ordinary telephone network hop to a caller’s phone.

Telnyx WebRTC is not used. Browser audio here is Voice API media streaming plus this relay. That design choice does not extend any vendor BAA to this application, a laptop, a browser, or a carrier hop.

Ordinary phone calls leave the Telnyx network and travel over other carriers. Those hops are outside this application.

Email and web chat, if enabled later, have extra healthcare requirements and are not confirmed eligible here. Keep PHI disabled on those channels until you have written confirmation.

### Alternative hosting

The sample deploy target is Telnyx Edge Compute with Edge SQLDB and StatefulActors. Other hosts are possible if you replace those platform pieces:

| Host | Notes |
| --- | --- |
| Telnyx Edge | Matches the sample manifests. Confirm Compute coverage before any PHI. |
| AWS ECS / Fargate | Run the Next.js server and relay as containers. Replace Edge SQLDB with a database you operate, and replace StatefulActors with a process or service that can hold WebSocket rooms. |
| Google Cloud Run | Same container split. Cloud Run request timeouts and WebSocket support need a design review for long-lived audio sockets. |
| Fly.io or Render | Practical for a public demo on fictional data. Confirm BAAs, regions, and disk encryption before PHI. |
| Self-hosted Kubernetes | Full control of network policy, secrets, and storage. You operate upgrades, certificates, and backups. |

Any host that carries PHI needs a BAA (or equivalent contract), encryption in transit and at rest, access control, and logging that your counsel accepts.

### Alternative recording and media storage

Recording stays off until you configure storage and turn the feature on.

| Option | Notes |
| --- | --- |
| Leave recording off | Default. No call audio is kept by the product. |
| Telnyx Cloud Storage | Sample manifests show an S3-compatible Telnyx endpoint. Confirm BAA coverage and retention. |
| Customer-owned AWS S3 | Use SSE-KMS, a private bucket, blocked public access, and a BAA with AWS. Point `CC_RECORDING_ENDPOINT`, `CC_RECORDING_REGION`, and `CC_RECORDING_BUCKET` at that bucket. |
| Google Cloud Storage | Use CMEK, uniform bucket-level access, and a BAA with Google. An S3-compatible gateway or a storage adapter change is required. |
| Azure Blob Storage | Use customer-managed keys and a BAA with Microsoft. An adapter or gateway is required. |
| Disable and export nothing | If you cannot meet storage, retention, and access rules, keep recording off. |

Authenticated playback, retention purge, and pause/resume exist in the app. They do not replace bucket policy, key management, or a BAA.

## Repository layout

| Path | Role |
| --- | --- |
| `app/` | Next.js pages and routes |
| `components/workspace/` | Staff workspace |
| `lib/` | Call engine, Center state machine, auth, recording, softphone client |
| `relay/` | Audio relay, mixer, StatefulActor entry |
| `public/softphone/` | Browser capture and playback worklets |
| `migrations/` | SQLite / SQLDB schema |
| `scripts/` | Pack, live-check, and build helpers |
| `tests/` | Deterministic tests |
| `tools/fake-telnyx/` | Local fake Telnyx for tests |
| `docs/INSTALL.md` | Phone-system installer checks |
| `docs/COMPLIANCE_GAPS.md` | Confirmed controls, missing controls, and questions for Telnyx and legal |
| `docs/INTERNAL_WALKTHROUGH.md` | Engineering walkthrough of methods and tradeoffs |
| `docs/CALL-MAP.md` | Hosted actor call order |
| `test-caller/` | Optional fictional AI test caller. Artifacts stay gitignored. |

## License and data

Use fictional data until your organization has completed its agreements and reviews. Do not commit secrets, `.env` files, or database dumps.
