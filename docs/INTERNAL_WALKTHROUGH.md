# Internal engineering walkthrough

This note is for an internal write-up. It describes how the contact center works, what changed on this branch, how it was tested, and how the public template was simplified. It is not a compliance certification.

## Contents

1. [Voice API media streaming and WebRTC](#1-voice-api-media-streaming-and-webrtc)
2. [Audio relay](#2-audio-relay)
3. [Call and transfer state machine](#3-call-and-transfer-state-machine)
4. [Quality and latency work on this branch](#4-quality-and-latency-work-on-this-branch)
5. [Testing methodology](#5-testing-methodology)
6. [Configurable identifiers](#6-configurable-identifiers)
7. [Repository simplification](#7-repository-simplification)

For setup and deployment steps, start with the [README](../README.md).

## 1. Voice API media streaming and WebRTC

The product carries live call audio with **Telnyx Voice API media streaming**:

1. The caller reaches a Telnyx number attached to a Call Control application.
2. The console answers or queues the call and asks Telnyx to stream bidirectional PCMU audio.
3. The StatefulActor audio relay receives those frames, mixes them, and forwards them to the staff browser over WebSocket.
4. The browser captures the microphone, encodes 20 ms PCMU frames, and plays received frames through an AudioWorklet.

WebRTC (`@telnyx/webrtc`, SIP.js, `RTCPeerConnection`) is not used. `tests/no-webrtc.test.mjs` fails if those packages or symbols appear in product source.

| Topic | Voice API media streaming (this repo) | Browser WebRTC SDK |
| --- | --- | --- |
| Who owns the call | Telnyx Call Control keeps the PSTN leg and call state. | The browser SDK owns a WebRTC session to Telnyx. |
| NAT / ICE | The browser opens a WebSocket to the relay. No ICE candidate dance. | Needs STUN/TURN and careful firewall rules. |
| Server role | Relay mixes, holds, and fans out 20 ms frames. | Media usually goes browser ↔ Telnyx; a custom mixer is harder. |
| Staff phone | Not required. | Not required. |
| Healthcare posture | Telnyx WebRTC is not on the Telnyx BAA eligible list. Streaming still does **not** make this app, a laptop, or a carrier hop covered. | Same uncovered SDK path, plus extra vendor surface. |
| Latency budget | Extra hop through the relay (typically one 20 ms frame plus jitter buffer). | Often lower hop count, at the cost of SDK and BAA constraints. |

The incoming-call ringer is a separate local `<audio>` alert. It is not call audio.

## 2. Audio relay

`relay/` is a Telnyx Edge function with StatefulActors:

- **AudioRelay** rooms hold the Telnyx media socket and each staff browser socket.
- **CenterActor** stores call, agent, and queue records and runs one turn at a time.
- **SenderActor** delivers outbound commands.

Mixer rules live in `relay/src/mix.mjs`. Frames are 160-byte PCMU, 20 ms at 8 kHz. Hold and waiting music replace caller talk audio until Answer. Staff speech toward the caller gets a fixed +3 dB gain and a soft limiter (`relay/src/staff-gain.mjs`). Gain is applied only when a listener actually routes that staff source.

Browser playback (`public/softphone/playback-worklet.js`) uses a pre-allocated one-second ring buffer and carries the previous sample across frames so resampling does not click at 50 Hz frame boundaries. The audio thread does not allocate a new `Float32Array` per frame.

The browser client (`lib/softphone-client/`) resamples device audio to 8 kHz, encodes PCMU, and plays through an adaptive jitter buffer (`lib/softphone-client/jitter.mjs`).

## 3. Call and transfer state machine

The Center applies one event, writes records, and emits commands. Queue offering is centralized in `offerWaitingCalls()` so both busy-line mode (`CC_BUSY_LINES=1`) and live engine routing (`CC_BUSY_LINES=0`) ring staff in the same turn.

### Inbound

1. Caller hits the number, hears the phone menu, and lands on a line (queue).
2. If an assigned agent is Available and present in the browser, the call is offered and that tab rings.
3. If nobody is free, the caller stays queued with waiting music.

### Blind transfer to another line (`Send straight`, `target.kind === "line"`)

Observed failure before this branch: a blind transfer to another line left the call queued with no offer pass, so the target agent never rang. In live routing mode, `offerLines()` also returned no offers, and several release paths never called the engine offer helper.

Current behavior:

1. Sender starts `transfer.start` with `kind: "send_straight"` and a line target.
2. The sender’s part ends, the sender goes to wrap-up, and the call is enqueued on the target line.
3. The same turn runs `offerWaitingCalls()`. An available agent assigned to the target line is offered the call and the target tab is pushed an incoming offer.
4. The transferring agent is skipped while another eligible agent is free (`declined_agent_ids`, `avoid_agent_ids`, `avoid_until`).
5. If the target line is busy, the caller stays queued with waiting music. The live stream is reused; Answer does not start a second stream.
6. When the target agent answers, a new owner part opens. Sender and receiver wrap up independently.

`lineCheck` does not emit a later `relay_warm` that would clear hold after an authoritative waiting `relay_control` in the same turn.

### Warm transfer (`Talk first`)

The sender consults the target while the caller stays held. Completing the transfer hands the caller to the target. Cancel returns the caller to the sender. Regression coverage lives in `tests/blind-queue-transfer.test.mjs` and the existing transfer suites.

### Busy-line hold

When `CC_BUSY_LINES=1`, queue limits, overflow, and waiting callbacks follow the busy-line rules. Waiting callers hear music. Overflow can speak, then music resumes. Supervision remains a separate switch (`CC_SUPERVISION`) and stays refused unless that value is exactly `1`.

## 4. Quality and latency work on this branch

Applied, with tests:

- Playback worklet ring buffer and cross-frame interpolation (`tests/audio-quality-optimizations.test.mjs`).
- Lazy staff-gain in the relay mixer so hold and unrouted frames skip decode/boost/encode.
- Immediate offer after blind line transfer, so the target tab rings without waiting for an unrelated later event.

Left unchanged on purpose:

- `useDesk.js` still schedules a background refresh after `desk.post`. `tests/fix-speed.test.mjs` requires that refresh.
- `migrations/` stays. Those files are SQLite / SQLDB schema, not Postgres.

No live latency numbers are claimed here. Earlier answer-time harness measurements were local only, not a live-call study.

## 5. Testing methodology

Automated tests only were run for this branch. They use fake Telnyx servers, in-memory or local SQLite, and the Node test runner. Telnyx API secrets are unset.

Useful commands:

```bash
npm run verify
node --test tests/blind-queue-transfer.test.mjs tests/plain-words.test.mjs tests/supervision-switch.test.mjs tests/no-webrtc.test.mjs
```

`npm run verify` runs the full suite, the sign-in suite, the switches-off suite, relay tests, relay typecheck, and the production build.

What those tests prove:

- Blind line transfer offers the target-line agent in both busy-line modes.
- Sender exclusion, busy-queue waiting music, and warm-transfer regression.
- Staff screens stay free of plumbing words (`tests/plain-words.test.mjs`).
- Supervision stays off unless `CC_SUPERVISION=1`.
- No WebRTC / SIP.js product dependency.

What they do **not** prove:

- A live two-browser call on a real Telnyx number.
- Audio quality on a real headset and network.
- Hosted Edge cold-start behavior.
- HIPAA compliance.

A live check still needs owner approval, fictional callers, and two signed-in browser agents. Do not treat a green unit suite as a live pass.

Linux CI notes:

- Timeout handles stay referenced under `node --test` so Node 22 does not cancel a file while a hung read is still pending. Production still unrefs those timers.
- Softphone cleanup tests that place a fake inbound call still need the local fake Telnyx speech tools. `ffmpeg` is present on this image; macOS `say` is not.
- Pack scripts live in `scripts/pack-site.sh` and `scripts/pack-relay.sh`. The live check is `scripts/check-live.mjs`.

## 6. Configurable identifiers

Deployment-specific names, numbers, function ids, database ids, bucket names, and hosted URLs are generic and configurable:

- Product name: `CONTACT_CENTER_NAME`, default `Contact Center`.
- Runtime prefix: `CC_*`.
- Supervision switch: `CC_SUPERVISION`, same fail-closed meaning as before.
- Sample lines: General Support, Billing, Tier 2 Triage.
- Placeholder ids and `example.com` hosts in manifests.

## 7. Repository simplification

This tree is the simplified public template:

1. **`AGENTS.md` matches the current audio path.** Browser microphone capture with `getUserMedia` and AudioWorklet playback is required. WebRTC stays banned.
2. **Stale external-phone docs are gone.** `docs/agent-phone-behaviors.md` and `docs/parity-matrix.md` described the older evaluation and were removed.
3. **Release tooling is collapsed.** Pack scripts are `scripts/pack-site.sh` and `scripts/pack-relay.sh`. The live check is `scripts/check-live.mjs`. The local fake Telnyx stays in `tools/fake-telnyx/`. Historical `golive/` runbooks are out of the public tree. Changeover helpers remain in `scripts/` because migration tests still use them.
4. **Parked non-voice surfaces are removed.** Fax, clinician console, and patient-text screens, routes, helpers, and tests are gone. Unified messaging remains behind its off-by-default feature flag.
5. **Local defaults stay current.** Practice SQLite is `.data/cc.sqlite`. Swarm runtime defaults to `~/.cc-swarm`.
6. **One test entrypoint.** `npm run verify` runs suite, relay typecheck, and build.
7. **Node 22 timer tests stay honest.** Timeout handles stay referenced under the test runner and unref in production.

Keep `lib/call-engine.mjs` as a hot file if a multi-agent workflow continues. Do not add Postgres. Do not add a WebRTC calling client.
