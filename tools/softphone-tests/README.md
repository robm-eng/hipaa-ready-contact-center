# Softphone test tools (version 1)

Headless-Chrome tests for the browser softphone described in `softphone/SPEC.md`
(version 1 only: ring, answer, decline, talk both ways, hang up from either
side, wrap-up, outgoing calls) and `softphone/CONTRACT.md`.

Each staff person is a real Chrome window signed in to the site, with a
recorded voice playing as the fake microphone and the real page buttons
clicked the way a staff person would. A page tap records what the page would
play to the speaker. Transcripts come from a local `whisper` run, so:

- the staff words are heard in the caller-received audio (caller side), and
- the caller words are heard in the recorded browser playback (staff side).

Real phone numbers, secrets, and live calls never appear in normal local runs.

## Version 1 live calls (only four)

| Test | What it proves |
| --- | --- |
| `incoming-answer` | Incoming rings in the browser (not offered to a person whose microphone is blocked, and the page says what to do), Answer, sound both ways by transcript, staff Hang up, wrap-up saved, person Available again. Delay measured and reported. |
| `incoming-caller-hangup` | Incoming answered, sound both ways, caller hangs up first, call screen clears, wrap-up works, person Available. |
| `incoming-decline` | Maya declines: caller stays in line (same caller leg, not dropped), is offered to the next ready person (not Maya first), Luis answers, sound both ways, wrap-up, both Available. |
| `outgoing` | Dial from the browser dials only the customer number from the service line (never a staff phone), sound both ways, staff Hang up ends the caller leg, wrap-up, Available. |

Every test also checks: no Telnyx key or reusable relay token in page storage,
only version 1 buttons shown (no mute/hold/keypad/transfer/callback buttons),
no lines left open (app state, fake Telnyx, relay sockets), and prints the
measured delay.

Other version 1 checks covered by the local fixture and unit tests (without
extra live calls): mic blocked → not offered and the page says what to do;
no answer (offer timeout) → caller stays and is offered to the next ready
person; nobody ready → caller waits in line; decline is not re-offered to the
same person first; outbound refused with a clear message until microphone is
ready.

## Quick start (local rehearsal, no real calls)

```bash
node tools/softphone-tests/local/run-all.cjs
```

This one command boots, on free ports in `3160–3190`:

1. `local/standin-relay.cjs` — stand-in for the media relay (`CONTRACT.md`
   browser and Telnyx sockets, control endpoint, relay events, delay metrics).
2. `local/fake-telnyx.cjs` — fake Telnyx API + caller media (real PCMU 20 ms
   frames, click injection, caller recordings and transcripts).
3. `local/fake-app.cjs` — fixture contact-center app for version 1 (login,
   presence, offers, answer/decline/hangup, wrap-up, outbound dial).

Then it runs the four test scripts as separate processes, resets the services
between tests, and prints PASS/FAIL per test plus the delay line. Exit code is
0 only if every enabled test passes.

Options: `--only=incoming-answer,incoming-decline`, `--list`,
`--no-answer-ms=3500`, `SOFTPHONE_VERBOSE=1`.

Real app instead of the fixture:

```bash
node tools/softphone-tests/local/run-all.cjs --app-dir=/path/to/app --app-port=3170
```

The app is started with `npm run dev -- -p <port>`, `TELNYX_API_BASE_URL`
pointing at the fake Telnyx, `SOFTPHONE_RELAY_URL` / `SOFTPHONE_RELAY_SECRET`
pointing at the stand-in relay, and `CC_LOCAL_DB_PATH=:memory:`. Reserved
ports (3000, 3010, 3011, 3014, 3027) are refused.

## Requirements

- macOS with `say` and `ffmpeg` (voice files are generated on first run into
  `tools/softphone-tests/voices/`, gitignored).
- Local `whisper` (`/opt/homebrew/bin/whisper` or `SOFTPHONE_WHISPER`); model
  `base` by default, override with `SOFTPHONE_WHISPER_MODEL`.
- Playwright (`playwright`
  is found automatically, or set `SOFTPHONE_PLAYWRIGHT`).
- Google Chrome (`/Applications/Google Chrome.app`, or `CHROME_PATH`).
- Node 22.5+ (uses the built-in `WebSocket` and `node:sqlite`-free code).

## What each check means

- **Sound both ways by transcript.** Staff fake mic loops a recorded phrase
  (`staff_maya`: "redwood silver kettle", `staff_luis`: "canyon maple rocket",
  `staff_priya`: "jungle amber pencil") while the scripted caller repeats
  `caller_a`: "pelican copper marigold" or `caller_b`: "lantern violet
  compass". Matching needs at least 2 of 3 unguessable words. Transcripts
  come from `whisper` on the recorded audio: browser playback chunks for what
  the staff heard, and caller-received frames (with silence for gaps, anchored
  to wall clock) for what the caller heard.
- **Loudness.** Both directions must be above `AUDIBLE_MIN_DB` (-34 dBFS) in
  the window; silence counts below `SILENCE_MAX_DB` (-38 dBFS).
- **Delay.** Local mode reports relay metrics from `/local/stats`
  (staff→relay, relay queue, staff→caller, caller→staff), browser WebSocket
  frame gap/jitter, ping RTT, and a click round trip: caller speech is paused
  briefly, a 100 ms 1 kHz click is injected on the caller leg, and its onset
  is timed in the staff browser's recorded playback (about 90–115 ms locally).
  Live mode reports browser frame gap/jitter and ping RTT.
- **Clean end.** App state must show no open calls, no unfinished wrap-up,
  staff Available, test mode off; local also checks fake Telnyx calls/streams
  are ended and relay rooms/sockets are closed.
- **No secrets in the browser.** Page storage/localStorage/sessionStorage/cookies
  and the URL must not hold a Telnyx key, JWT-like long token, or token named
  cookie. (The short-lived single-use relay token is held only in script memory.)

## Live runner (only when the owner opens the gate)

```bash
node tools/softphone-tests/runner.cjs            # plan + safety checks, places nothing
node tools/softphone-tests/runner.cjs --execute  # place the 4 calls
```

Refuses (exit 2, prints `REFUSED: ...`) unless:

- `cc-swarm/live-test.json` is open (`open: true`, valid expiry within
  48 h, approved numbers only, caps no larger than the hard approval caps:
  $12, 30 calls, 4 at once, 5 minutes a call, 240 minutes total);
- `TELNYX_API_KEY` is in the environment (never read from `.env`, never
  printed);
- every relevant connection reports 0 active calls (checked with a GET-only
  inventory call; fails closed if the check cannot be completed);
- `SOFTPHONE_APP_URL` (or `--app-url`) is set.

`--execute` starts the app's test-run gate when present, runs the enabled
tests one at a time (so a delay measurement never shares a call), enforces the
call/spend limits before each test, hangs up anything still active and stops
the test run at the end — including after `SIGINT`/`SIGTERM` — and writes
evidence JSON with mode 0600 under
`cc-swarm/evidence/softphone/live-v1-<timestamp>.json` (no secrets, numbers
masked). Each test script also refuses on its own if the gate is closed.

Staff login in live mode uses the page's own login form when present
(usernames `sp_maya`, `sp_luis`, `sp_priya`), otherwise the operator login
gate with the password file outside the repo. For a live site with real person
accounts, set `SOFTPHONE_PEOPLE_FILE` to a JSON file outside the repo with mode
0600 and a flat map `{"maya":{"username","password","agentId","name"}}`. It is
used only for a live login page that asks for a username; the file is refused
if others can read it, its contents are never printed or saved in results, and
the person's `agentId` and `name` from the file are used because live staff ids
may differ. Copy and local runs ignore it.

## Unit checks for the tools

```bash
node --test tools/softphone-tests/unit.test.mjs
```

Covers gate refusals and caps, PCMU/WAV math, loudness and marker matching,
delay stats/click onset, clean-end checks, relay token auth and single use, the
fixture's offer/decline/no-answer/nobody-ready rules, runner refusals and dry
run, live test refusal when the gate is closed, and the `SOFTPHONE_PEOPLE_FILE`
loader (outside-repo path, mode 0600, flat shape, identity override). Run the
unit files individually or with `node --test tools/softphone-tests/*.unit.test.mjs`.

## Files

- `config.cjs` — numbers, caps, gate reader, staff/caller definitions, the 4
  tests, argument parsing, Playwright/Chrome lookup.
- `audio.cjs` — G.711 PCMU codec, WAV read/write/resample, loudness helpers.
- `voices.cjs` — generates voice WAVs with macOS `say` + `ffmpeg`.
- `checks.cjs` — whisper transcription, marker matching, loudness, transcript
  windows, delay stats, click onset, clean-end check.
- `browser-tap.cjs` — injected into each staff page: records AudioContext
  playback to `destination`, logs incoming audio WebSocket frames, ping RTT.
- `staff-browser.cjs` — launches Chrome per staff with fake mic WAV, logs in,
  enables microphone, clicks Answer/Decline/Hang up/Call/Finish wrap-up, drains
  playback and socket logs, captures console errors.
- `scenario.cjs` — shared test context: local/live helpers, both-ways sound
  proof, click delay, delay report, browser storage secret check, version 1
  button check, no-open-lines check, structured `SOFTPHONE_RESULT` output.
- `tests/t-*.cjs` — the four version 1 test scripts.
- `local/standin-relay.cjs`, `local/fake-telnyx.cjs`, `local/fake-app.cjs`,
  `local/fixture-client.cjs`, `local/mic-worklet.cjs`,
  `local/player-worklet.cjs` — local rehearsal services and fixture page.
- `local/run-all.cjs` — one-command local rehearsal.
- `live/live-ops.cjs` — Telnyx GET-only checks, operator login, AI test caller
  placement/hangup, conversation transcripts.
- `runner.cjs` — gated live runner.
- `unit.test.mjs` — checks for the tools and fixture behavior.
- `NOTES.md` — research notes from before the build.
