# Telnyx Voice Contact Center

An open-source **browser contact center** built on **Telnyx Voice API media streaming**, a **StatefulActor audio relay**, and a **Next.js console**. Staff answer, hold, and transfer calls in the browser. No staff phone numbers, and no WebRTC client.

> [!IMPORTANT]
> This is a **reference template**, not a HIPAA compliance certification. It is **not HIPAA compliant out of the box**. Read [6. HIPAA boundaries](#6-hipaa-boundaries-alternative-hosting--recording-storage) before using it with protected health information.

**Contents:** [1. Overview](#1-overview--what-you-get) · [2. Quickstart](#2-quickstart-run-locally-in-2-minutes) · [3. Production setup](#3-step-by-step-production-setup-telnyx) · [4. How a call flows](#4-how-a-call-flows-architecture) · [5. Build and verification](#5-build--verification-chronology) · [6. HIPAA boundaries](#6-hipaa-boundaries-alternative-hosting--recording-storage) · [7. Repository map](#7-repository-map--deeper-docs)

---

## 1. Overview & What You Get

A working contact center you can run locally in minutes with fictional data, then deploy to any host that serves public HTTPS for live calls. I deployed it on Telnyx Edge, so the sample manifests and the steps below use Edge. It is meant as a starting point for teams building voice workflows on Telnyx.

| Area | Included |
| --- | --- |
| **Phone menu and queues** | IVR menu, lines (queues), waiting music. Default lines: General Support, Billing, Tier 2 Triage. |
| **Staff workspace (My work)** | Incoming offers, Answer / Decline, hold, mute, keypad, transfer, hang up, wrap-up, click-to-call, callbacks. |
| **Transfers** (`CC_TRANSFERS=1`) | **Talk first** (warm) and **Send straight** (blind, to another line or agent). Busy target lines keep the caller on hold music. |
| **Supervisor** | Queue counts, staff presence, live calls. Listen / coach / join stay off unless `CC_SUPERVISION=1`. |
| **History and reports** | Searchable call history, outcomes, durations. |
| **Recording** | Off by default. When enabled, playback needs recording permission and retention can purge expired recordings. |
| **Access control** | Shared operator gate, optional per-person sign-in (`CC_PERSON_LOGIN=1`), capability-based permissions. |
| **Storage** | Local SQLite (`node:sqlite`) for practice, Telnyx Edge SQLDB when hosted. No Postgres. |

The display name defaults to **Contact Center**. Change it with `CONTACT_CENTER_NAME`.

---

## 2. Quickstart: Run Locally in 2 Minutes

**Requirements:** Node.js **22.5 or newer**, npm, and Chrome, Edge, or Safari with microphone permission. No Telnyx account or secrets needed.

```bash
git clone https://github.com/robm-eng/hipaa-ready-contact-center.git
cd hipaa-ready-contact-center
npm ci
(cd relay && npm ci)
npm run dev
```

Open **<http://127.0.0.1:3000>**.

- **Zero secrets:** practice mode runs without `.env` and uses made-up people and reserved 555 numbers. No real calls are placed.
- **Local database:** practice state is stored in `.data/cc.sqlite` (gitignored). Override with `CC_LOCAL_DB_PATH`.
- **Optional config:** `cp .env.example .env` if you want to try feature switches locally. Never commit `.env`.

### Try the practice desk

1. Open **My work** and click **Enable ringer**.
2. Start the phone and allow the microphone.
3. Place a practice call, click **Answer**, then try **Hold**, **Mute**, **Keypad**, and **Transfer**.
4. Hang up, choose an **Outcome**, and finish wrap-up.
5. Look at **Supervisor**, **History**, **Setup**, and **Privacy**.

### Run the checks

```bash
npm run verify        # everything below, plus relay typecheck and the production build
npm test              # full deterministic suite, Telnyx secrets unset
npm run test:signin   # same suite with per-person sign-in on
npm run test:off      # release switches off
npm run build
```

---

## 3. Step-by-Step Production Setup (Telnyx)

### Step 1. Prerequisites

| Need | Notes |
| --- | --- |
| Telnyx account | With API access. |
| Voice API (Call Control) application | Its event webhook will point at your console. |
| Phone number | Assigned to that Call Control application. |
| Somewhere to host the website | Any host that serves the console and relay over public HTTPS and supports long-lived WebSockets. It doesn't have to be Telnyx Edge, but that's how I did it, and Steps 2 to 4 use it. For other hosts, see [Alternative hosting](#alternative-hosting). |
| Telnyx Edge CLI (`telnyx-edge`), if you host on Edge | Installed and signed in (`telnyx-edge auth login`). See the [Edge quickstart](https://developers.telnyx.com/docs/edge-compute/quickstart). |
| Node.js 22.5+ and a clean git checkout | The pack scripts refuse a dirty or untracked working tree. |

### Step 2. Create the Edge resources and set the manifests

The sample manifests ship with placeholder ids. Create your own resources, then put their ids in the manifests.

```bash
# In an empty scratch folder, NOT inside this repo (new-func scaffolds files):
telnyx-edge new-func -l js -n contact-center          # console function -> copy its func_id
telnyx-edge new-func -l ts -n cc-audio-relay --actor  # relay function   -> copy its func_id
telnyx-edge storage sqldb create --name contact-center-db   # shared database -> copy its id
```

| File | Replace |
| --- | --- |
| `func.toml` | `func_id` (console) and the SQLDB `id`. |
| `relay/telnyx.toml` | `func_id` (relay) and the same SQLDB `id`. |
| Both files | `APP_PUBLIC_URL`, `CENTER_URL`, `CENTER_RELAY_URL` (`example.com` placeholders), and the recording bucket values if you use recording. |

Both functions share **one** SQLDB database. Migrations run automatically on first query. Commit the manifest changes before packing.

### Step 3. Configure secrets and environment variables

Secrets go in the Edge secret store, never in git or the manifests:

```bash
telnyx-edge secrets add CC_OPERATOR_PASSWORD "<choose-a-password>"
telnyx-edge secrets add CC_SESSION_SECRET "<long-random-string>"
telnyx-edge secrets add CENTER_SECRET "<at-least-32-characters>"
telnyx-edge secrets add SOFTPHONE_RELAY_SECRET "<long-random-string>"
telnyx-edge secrets add TELNYX_PUBLIC_KEY "<account-public-key>"
```

The relay reads `TELNYX_API_KEY` through its `[telnyx]` binding. Non-secret settings live in `[env_vars]` in the manifests. `.env.example` lists the settings with placeholder values.

**Required for live hosted mode**

| Variable | Where | Purpose |
| --- | --- | --- |
| `TELNYX_API_KEY` | Secret / binding | Turns on live mode and calls the Telnyx API. |
| `TELNYX_PUBLIC_KEY` | Secret | Ed25519 key that verifies Telnyx event signatures. Live events are rejected if it is missing. |
| `TELNYX_CONNECTION_ID` | Setting or secret | Call Control application id. |
| `TELNYX_FROM_NUMBER` | Setting or secret | Number customers dial, and the outbound caller ID. |
| `CC_OPERATOR_PASSWORD` | Secret | Shared login password. The login gate fails closed without it on non-local hosts. |
| `CC_SESSION_SECRET` | Secret | Signs session cookies. Required when `CC_PERSON_LOGIN=1`. |
| `CENTER_SECRET` | Secret | Shared secret between console and relay. At least 32 characters. |
| `SOFTPHONE_RELAY_SECRET` | Secret | Signs browser room access for the relay. |
| `APP_PUBLIC_URL` | `[env_vars]` | Public HTTPS address of the console. Telnyx events are posted under this origin. |
| `CENTER_URL` | `[env_vars]` | Public HTTPS address of the relay (call service address). |
| `CENTER_RELAY_URL` | `[env_vars]` | Public HTTPS address of the relay. `SOFTPHONE_RELAY_URL` is accepted as a fallback. |

**Optional**

| Variable | Default | Purpose |
| --- | --- | --- |
| `CONTACT_CENTER_NAME` | `Contact Center` | Display name, default greeting, hold message. |
| `CC_PERSON_LOGIN` | Off locally; `1` in sample manifests | Per-person accounts. |
| `CC_TRANSFERS` | `0` in sample manifests | `1` turns on transfers. |
| `CC_BUSY_LINES` | `0` in sample manifests | `1` turns on busy-line queue rules. |
| `CC_CALLBACKS` | `0` in sample manifests | `1` turns on callbacks. |
| `CC_SUPERVISION` | `0` | Listen / coach / join stay refused unless exactly `1`. |
| `CC_FEATURE_RECORDING` | Off | Recording feature flag. |
| `CC_RECORDING_BUCKET` / `CC_RECORDING_REGION` / `CC_RECORDING_ENDPOINT` | Sample placeholders | Object storage for recordings. |
| `CC_FEATURE_AI_ASSISTANTS`, `CC_FEATURE_UNIFIED_MESSAGING`, `CC_FEATURE_CHAT_EMAIL_CHANNELS`, `CC_FEATURE_CUSTOMER_PROFILE`, `CC_FEATURE_ONBOARDING` | Off | Optional surfaces. Keep PHI off chat and email channels. |
| `CC_LOCAL_DB_PATH` | `.data/cc.sqlite` | Local practice database path. |
| `CC_SWARM_ROOT` | `~/.cc-swarm` | Optional swarm runtime directory. |

The switches and the three recording values must match between `func.toml` and `relay/telnyx.toml`.

### Step 4. Deploy the relay, then the console

```bash
npm run verify

bash scripts/pack-relay.sh HEAD /tmp/cc-relay-pack
(cd /tmp/cc-relay-pack/relay && telnyx-edge ship)

PACK_EXPECT_FUNC_ID=<your-console-func-id> bash scripts/pack-site.sh HEAD /tmp/cc-site-pack
(cd /tmp/cc-site-pack && telnyx-edge ship)
```

- `pack-relay.sh` writes the packed relay to `<DIR>/relay`; ship from there, where `telnyx.toml` is.
- `pack-site.sh` checks that `func.toml` names the expected console `func_id`. The default expectation is the placeholder id, so set `PACK_EXPECT_FUNC_ID` to your own id.
- Neither pack script ships anything or copies `.env`.
- A fresh deploy can return 404 briefly while the new revision starts. `/health` returns 200 when the console is ready.

### Step 5. Point the webhook, then check

1. In the Telnyx portal, set the Call Control application's event URL to `https://YOUR-CONSOLE-HOST/api/telnyx/voice/webhook`, and confirm the phone number is assigned to it.
2. Check health:
   ```bash
   curl -fsS https://YOUR-RELAY-HOST/health
   curl -fsS https://YOUR-CONSOLE-HOST/health
   ```
   `/health` reports the names of any missing settings, never their values.
3. Optional read-only release check: `node scripts/check-live.mjs --after relay`, then `--after site`. It sends only GET requests and read-only CLI queries. Its target URLs, function ids, and database id are constants in the `LIVE` object at the top of the script, set to the sample placeholders, so update them to your deployment first.
4. Sign in, create the first admin, add people, assign lines, and place a test call with fictional data.

Live events need a public HTTPS URL. Handlers verify the Telnyx signature and ignore duplicate event ids.

---

## 4. How a Call Flows (Architecture)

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
    microphone (getUserMedia) + AudioWorklet playback
    Answer / Hold / Transfer / Hang up
```

1. **Inbound PSTN call.** The caller dials your Telnyx number.
2. **Voice API webhook.** Telnyx posts call events to the console, which verifies the signature.
3. **IVR and queue.** The caller hears the phone menu and lands on a line. If an assigned, available agent is present in the browser, the call is offered and that tab rings. Otherwise the caller waits with waiting music.
4. **Media stream.** The console asks Telnyx to stream bidirectional PCMU audio to the relay.
5. **Audio relay.** StatefulActor rooms mix caller and staff frames, play hold and waiting music, and forward audio to each staff browser over WebSocket.
6. **Browser AudioWorklet.** The browser captures the microphone with `getUserMedia`, encodes 20 ms PCMU frames, and plays received frames through an AudioWorklet with a jitter buffer.
7. **Transfers, hold, recording.** Staff can hold, warm transfer (**Talk first**), or blind transfer (**Send straight**). If recording is enabled, it is stored in the configured bucket.
8. **Wrap-up.** After hang up, the agent picks an outcome; the call appears in History.

| Piece | Role |
| --- | --- |
| Telnyx Voice API | Answers the caller, runs the phone menu, starts media streaming, reports call events. |
| Audio relay (`relay/`) | StatefulActor rooms, mixer, hold and waiting music, WebSocket fan-out. |
| Next.js console (`app/`, `components/`, `lib/`) | Staff workspace, supervisor view, history, setup, and the Center state machine. |
| SQLite / Edge SQLDB | Practice state locally, hosted state on Edge. |

**Why media streaming instead of WebRTC?** Telnyx Call Control keeps the PSTN leg and call state on the server, so transfers, queues, hold music, and mixing are handled centrally. The browser only opens a WebSocket to the relay, with no ICE/STUN/TURN setup. `tests/no-webrtc.test.mjs` fails if WebRTC or SIP.js appears in product source. The incoming-call ringer is a separate local alert sound, not call audio. See [docs/INTERNAL_WALKTHROUGH.md](docs/INTERNAL_WALKTHROUGH.md) for the comparison table.

---

## 5. Build & Verification Chronology

| Stage | What was built or fixed | How it was checked |
| --- | --- | --- |
| 1. Core voice and IVR | Inbound calls, phone menu, queues, browser answer / hold / mute over Voice API media streaming and the relay. | Deterministic tests with fake Telnyx servers and local SQLite. |
| 2. Transfers and busy lines | Blind line transfers now offer the call to an available agent on the target line right away. Warm transfer (**Talk first**) lets the sender consult, then hand off or cancel. Busy target lines keep the caller on waiting music. | `tests/blind-queue-transfer.test.mjs` and the transfer suites, in both busy-line modes. |
| 3. Audio quality | Playback worklet uses a pre-allocated one-second ring buffer and carries the previous sample across frames. Relay applies staff gain lazily, only when a listener routes that staff source. | `tests/audio-quality-optimizations.test.mjs`. The walkthrough claims no live latency numbers. |
| 4. Live caller testing | Optional Telnyx AI assistant test caller in `test-caller/` places fictional calls through the menu so a person can answer in the browser. | Manual live checks with fictional callers; a green unit suite is not a live pass. |
| 5. Public template cleanup | Parked non-voice modules, stale docs, and old runbooks removed; pack and live-check scripts consolidated in `scripts/`. | [PR #1](https://github.com/robm-eng/hipaa-ready-contact-center/pull/1), merged to `main`. |
| 6. One verification gate | `npm run verify` runs the full suite, sign-in suite, switches-off suite, relay tests, relay typecheck, and production build. | Passed with 0 failures on the simplified `main`. |

---

## 6. HIPAA Boundaries, Alternative Hosting & Recording Storage

**This repository is not HIPAA compliant by itself.** Cloning it, turning on login, or hosting it on Telnyx does not make an organization compliant. HIPAA compliance is an organizational program. This is not legal advice.

| Built into this template | Owned by your organization |
| --- | --- |
| Per-person sign-in (`CC_PERSON_LOGIN=1`) and a shared operator gate that fails closed without `CC_OPERATOR_PASSWORD` on non-local hosts. | An executed BAA with Telnyx covering the Voice API services you use. |
| Signed session cookies (`HttpOnly`, `SameSite=Lax`) and same-origin checks on cookie-mutating routes. | BAAs with every hosting, storage, logging, transcription, email, and support vendor that can touch PHI. |
| Capability-based access: permissions, not role names. | A signed Telnyx Compute / Edge addendum before PHI runs on Telnyx hosted compute. Until then, fictional data only. |
| Telnyx Ed25519 signature checks; live mode fails closed without `TELNYX_PUBLIC_KEY`. | Encryption at rest and customer-managed keys (KMS / CMEK) for databases, recordings, backups, and logs. |
| Log redaction and a PHI pattern guard on configuration text (a pattern check, not a certification). | Immutable or retained audit logs, access reviews, and workforce training. |
| TLS / WSS when the host is configured for HTTPS. | Endpoint controls for staff computers, browsers, headsets, and networks. |
| Recording off by default; permission-limited playback and retention purge when enabled. | Incident response, breach notification, backup, and disaster recovery. |
| Supervision refused unless `CC_SUPERVISION=1`. Practice mode uses fictional data and 555 numbers. | Independent security and legal review of the full call path, including carrier hops to the caller's phone. |

Avoiding Telnyx WebRTC does not extend any vendor BAA to this application, a laptop, a browser, or a carrier hop. Ordinary phone calls travel over other carriers outside this application. Email and web chat have extra healthcare requirements and are not confirmed eligible here.

More detail: [docs/COMPLIANCE_GAPS.md](docs/COMPLIANCE_GAPS.md).

### Alternative hosting

| Host | Notes |
| --- | --- |
| Telnyx Edge | Matches the sample manifests. Confirm Compute coverage before any PHI. |
| AWS ECS / Fargate | Run console and relay as containers. Replace Edge SQLDB and StatefulActors with services you operate. |
| Google Cloud Run | Same container split. Review request timeouts and WebSocket support for long-lived audio sockets. |
| Fly.io or Render | Practical for a public demo on fictional data. Confirm BAAs, regions, and disk encryption before PHI. |
| Self-hosted Kubernetes | Full control of network, secrets, and storage. You operate upgrades, certificates, and backups. |

Any host carrying PHI needs a BAA (or equivalent), encryption in transit and at rest, access control, and logging your counsel accepts.

### Alternative recording and media storage

| Option | Notes |
| --- | --- |
| Leave recording off | Default. No call audio is kept by the product. |
| Telnyx Cloud Storage | Sample manifests show an S3-compatible Telnyx endpoint. Confirm BAA coverage and retention. |
| Customer-owned AWS S3 | SSE-KMS, private bucket, blocked public access, AWS BAA. Set `CC_RECORDING_ENDPOINT`, `CC_RECORDING_REGION`, `CC_RECORDING_BUCKET`. |
| Google Cloud Storage | CMEK, uniform bucket-level access, Google BAA. Needs an S3-compatible gateway or adapter change. |
| Azure Blob Storage | Customer-managed keys and Microsoft BAA. Needs an adapter or gateway. |

Authenticated playback, retention purge, and pause/resume do not replace bucket policy, key management, or a BAA.

---

## 7. Repository Map & Deeper Docs

```text
.
├── app/                  Next.js pages and API routes (including the Telnyx webhook)
├── components/workspace/ Staff workspace screens
├── lib/                  Call engine, Center state machine, auth, recording, softphone client
├── relay/                Audio relay, mixer, StatefulActor entry (relay/telnyx.toml)
├── public/softphone/     Browser capture and playback worklets
├── migrations/           SQLite / SQLDB schema
├── scripts/              pack-site.sh, pack-relay.sh, check-live.mjs, build helpers
├── tests/                Deterministic tests
├── tools/fake-telnyx/    Local fake Telnyx for tests
├── test-caller/          Optional fictional AI test caller
├── docs/                 Deeper documentation
├── func.toml             Console Edge manifest (placeholders)
└── .env.example          Local settings template (placeholders only)
```

| Doc | Read it for |
| --- | --- |
| [docs/INTERNAL_WALKTHROUGH.md](docs/INTERNAL_WALKTHROUGH.md) | Engineering walkthrough: audio path, relay, transfer state machine, testing, simplification. |
| [docs/CALL-MAP.md](docs/CALL-MAP.md) | Hosted actor call order. |
| [docs/INSTALL.md](docs/INSTALL.md) | Phone-system installer and checks. |
| [docs/COMPLIANCE_GAPS.md](docs/COMPLIANCE_GAPS.md) | Confirmed controls, missing controls, questions for Telnyx and legal. |
| [docs/UI_HANDOFF.md](docs/UI_HANDOFF.md) | UI notes. |
| [AGENTS.md](AGENTS.md) | Contributor rules and the audio architecture that must not change. |

## License and data

Use fictional data until your organization has completed its agreements and reviews. Do not commit secrets, `.env` files, or database dumps.
