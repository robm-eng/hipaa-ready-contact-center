# Browser softphone audio checks (headless Chrome)

Runs the real `lib/softphone-client` modules and the `public/softphone`
AudioWorklet files in headless Chrome against a small fake relay written for
these checks (`fake-relay.mjs`). It needs no app server, no `.env`, no Telnyx
key, and no network beyond `127.0.0.1`.

```sh
node tests/softphone-client/run.mjs
```

Background-tab timer check (real app, frozen page timers, worker ticker):

```sh
node tests/softphone-client/ticker-real.mjs
```

Real-app ring check through the workspace screens:

```sh
node tests/softphone-client/real-app.mjs
```

Real-app slow-site check: "Starting phone" while presence is slow, Call
refused once retries after a presence resend, refused twice shows the site's
message next to Call, and leaving the page sends the release beacon:

```sh
node tests/softphone-client/ready-real.mjs
```

Optional environment variables:

- `PLAYWRIGHT_CORE_PATH` – folder with `playwright-core` (defaults to the local
  install under `/path/to/home/.hermes/hermes-agent/node_modules`, then
  Node resolution).
- `CHROMIUM_PATH` – Chromium or Chrome executable (defaults to the local
  Playwright cache under `~/Library/Caches/ms-playwright`).
- `SOFTPHONE_TEST_TMP` – where the recorded voice WAV is written (defaults to
  `<os tmpdir>/opencode-softphone-b/voice.wav`).

The recorded voice is generated at run time with macOS `say` (48 kHz, 16-bit
mono WAV) and used as Chrome's fake microphone
(`--use-file-for-fake-audio-capture`).

What it checks:

1. **Incoming call / capture** – Start phone (idle → ready), devices listed,
   live level moves, presence reports ready. The WebSocket uses the
   `["ccv1", token]` subprotocol (token never in the URL), the token is single
   use, and 168-byte PCMU frames arrive with consecutive sequence numbers and
   ~20 ms clock steps. The relay-received speech is compared with the recorded
   voice (best normalized correlation against the looped recording, plus RMS
   and speech-frame share).
2. **Playback** – the relay sends a paced 440 Hz PCMU tone; an AnalyserNode tap
   on the playback worklet hears it (RMS and 440 Hz pitch), the jitter buffer
   stays within 60–160 ms and loses no frames.
3. **Ping/rtt** – the 5 s application ping gets a pong and `rttMs` is set.
4. **Mute** – `{t:"mute",on:true}` reaches the relay; zero frames reach the
   relay and the capture worklet encodes nothing while muted; level is 0.
   Unmute resumes clear speech.
5. **Dropped socket** – the relay destroys the socket; the client shows
   `reconnecting` then `connected` with a fresh token (new `jti`) after the
   ~250 ms wait, frames and clear speech resume. Mute survives reconnect: the
   new socket's first message is mute and it sends no frames until unmuted.
6. **Disconnect / outgoing** – local disconnect returns to ready without
   reconnecting; a second call id connects and sends clear speech.
7. **Reload** – mute choice is stored, the reloaded page starts muted after
   the Start button click, sends no frames, and resumes on unmute.
8. **Two tabs** – the second tab gets `other_tab`, is not ready, `Use it here`
   takes over, the relay closes the first socket with 4001 and the first tab
   shows `other-tab` without reconnecting.
9. **Blocked / missing microphone** – plain blocked and no-microphone states,
   `connect()` refuses, presence reports `denied`/`none` and not ready, no
   token is requested.
10. **Page errors** – no uncaught page errors or console errors.

The fake relay log is available at `GET /__test/state` with per-connection
text/binary frames, tokens (`jti` used once), presence answers and tone
history. Test controls: `POST /__test/{reset,drop,close,tone,stop-tone,bye,relay-state,fail-token}`.
