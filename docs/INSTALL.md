# Installing and checking the phone system

The Setup page shows one plain **Phone system** line for managers. The
installer command in this file is for the person who installs or repairs the
site. It talks to a running site through the same routes the Setup page uses
(`GET/POST /api/telnyx/setup` and `POST /api/test-run`) and signs in the way
`scripts/check-live.mjs` and `tools/softphone-tests` do. It never prints a
password, cookie, API key or raw provider error.

No command here buys, ports, moves or deletes a phone number, creates a
Telnyx application, or places a call. The site's server holds the Telnyx key
and makes any provider calls. Use this against a local practice server or
fakes unless a live test has been approved.

## Before you start

You need:

- the site address (`https://...` for a hosted site, or `http://127.0.0.1:PORT`
  for a local practice server);
- a sign-in with access to Setup (`settings:write`). That is either the
  shared site password or an admin/staff person account.

The command can read the password from a file or the environment. Prefer a
file or environment variable you control; do not paste a password into shell
history where you can avoid it.

### Choosing the site

Use `--site URL` (or `--app-url URL`). The environment variables
`SOFTPHONE_APP_URL`, then `APP_PUBLIC_URL`, then `CC_SITE_URL` are read if no
flag is given. A URL with a username or password inside it is refused.
`https://` is required for any site except a local practice server on
`http://localhost`, `http://127.0.0.1` or `http://[::1]`; the command will
not send a password over plain `http://` to any other host.

### Signing in

The command never uses a built-in password file. Give the password from a
file or the environment.

Shared site password (the default, `POST /__login`):

- `--password-file FILE`, or
- `SOFTPHONE_PASSWORD_FILE=FILE`, or
- `CC_OPERATOR_PASSWORD` in the environment.

Person account (`POST /api/auth/sign-in`):

- pass `--username NAME` (or set `CC_USERNAME`), and
- give the password with `--password-file FILE`, `CC_PASSWORD_FILE=FILE`, or
  `CC_PASSWORD`.

If a site uses person sign-in only, `/__login` answers 404 and the command
says to use `--username`. Wrong credentials are refused before any change.

Examples below assume the site and sign-in are already set in the environment.

## `check`

```sh
node scripts/phone-system.mjs check --site https://example.test
```

`check` only reads (`GET /api/telnyx/setup`). It prints the plain **Phone
system** line first, then every old Setup check with its details, so you can
see why the phone system is working or not.

What each line means:

- **Mode** — `practice` means sample data and no real calls; `live` means the
  site is configured for real calls.
- **Phone system** — the same sentence a manager sees on Setup, including
  `Tell <contact>` when something is known to be wrong. The contact comes
  from the server setting `CC_SUPPORT_CONTACT` (plain text, optional);
  without it the line says to tell the person who installed this system.
  When the key check or list request times out, hits a network fault, or
  gets 429 or 5xx, the line is `Can't check the phone system right now.
  Calls may still work.` with no contact: only a refused key (401/403)
  proves calls cannot come in or go out.
- **Voice API credentials** — in live mode, whether the site's Telnyx key was
  accepted (`accepted`), refused (`refused`, with HTTP status 401 or 403), or
  the check failed temporarily (`check failed`, with any other status or
  timeout). Only `refused` means live calls cannot come in or go out; a
  temporary failure leaves the phone system `unknown`. In practice mode this
  is `not checked in practice mode`. The key itself is never printed.
- **Number and application lookups** — when the chosen number or application
  is not in the listed pages, the site looks it up by itself before deciding
  anything. If that lookup fails on the network or server side, the phone
  system is reported as `unknown` instead of saying the number is not
  connected. A clean "not found" still reports the number or application
  problem in plain words.
- **Number mapping** — whether the number customers see (the outbound
  number) exists in the active number list (or was found by looking it up
  directly) and belongs to the selected Call Control application. `matched`
  is good; `mismatch` means the number belongs to another application;
  `unverified` means the list or selection could not confirm it; `not set`
  means nothing is chosen yet.
- **Voice webhook** — whether the selected Call Control application has a
  webhook address listed. `listed (delivery has not been tested)` only
  confirms the address is configured, not that Telnyx has delivered an
  event to it. In practice mode this is `not checked in practice mode`.
- **Webhook address** — the URL Telnyx is told to call: the selected
  application's webhook when one is listed, otherwise the site's default
  `/api/telnyx/voice/webhook` address (shown with that note).
- **Signature verification** — whether the site checks Telnyx webhook
  signatures. In live mode `not enforced` means unsigned webhooks are not
  accepted; configure `TELNYX_PUBLIC_KEY` on the site and redeploy before
  taking calls. In practice mode it is reported as not enforced in practice
  mode.
- **Staff phone** — the saved staff phone or SIP address. `allowed` means the
  number passed the guard (it is not a fixture, test number, sample 555
  number or AI-assistant line); it does not prove the phone rings.
  `blocked` gives the plain reason, for example a former test number or a
  line on an AI assistant connection. `none saved` means no phone is set.
- **Selected application / Selected number** — the current Setup choices.
- **Call Control applications** — every application the site can see, with
  its id, name and webhook address (or `none`). Use these ids with
  `set-application`.
- **Phone numbers** — every active number the site can see, with its status
  and the application it belongs to (or `no application`).
- **Warning** — any setup warning the server returned (for example practice
  mode or a missing public key).

The site also still returns the full old answer fields
(`keyTest`, `phoneNumbers`, `callControlApplications`, `agentEndpointCheck`,
and the rest) for `tools/softphone-tests` and `scripts/rehearsal`. The
`phoneSystem` field is added alongside them and never contains the API key,
addresses, or raw error details.

## `set-application ID`

```sh
node scripts/phone-system.mjs set-application 6d0a3f8c-... --site https://example.test
```

This chooses which existing Call Control application the site uses. It first
reads the site's application list; an unknown id is refused with the known
ids and nothing is written. On success it sends `POST /api/telnyx/setup` with
that application id, then reads the setup again and prints the new **Phone
system** line. It does not create or modify an application in Telnyx.

## `transcript-engine [ID]`

```sh
node scripts/phone-system.mjs transcript-engine --site https://example.test
node scripts/phone-system.mjs transcript-engine omi-health/omi-med-stt-v1 --site https://example.test
```

With no id, lists the saved transcript engine and the engines the site offers
(`GET /api/recordings/settings`). With an id, an unknown engine is refused with
the known ids and nothing is written; a valid id is saved through
`POST /api/recordings/settings` and the saved engine is read back. The staff
Call recording page no longer shows a transcript engine chooser, so installers
use this command to choose it. It does not change the other recording
settings.

## `test-run start|stop`

```sh
node scripts/phone-system.mjs test-run start --minutes 120 --max-calls 30 --site https://example.test
node scripts/phone-system.mjs test-run stop --site https://example.test
```

`start` turns on the approved test-call window through `POST /api/test-run`
(the same route the Setup notice uses). `--minutes` and `--max-calls` are
optional whole numbers of 1 or more; the server defaults apply when omitted.
It prints the end time in local time with the ISO time, and the call limit.
While a run is on, people with `settings:write` see the notice
"Test calls are running until ..." at the top of the workspace.

`stop` ends the run immediately and prints `Test calls stopped.` If no run is
on, the server refuses with HTTP 409 and the command exits 1. Only start a
test run for an approved test window and always stop it when finished.

## Exit codes and failures

- `0` — the command succeeded.
- `1` — the site refused the sign-in or action, an id was unknown, or the
  phone system did not answer as expected.
- `2` — a usage mistake (missing site, unknown command, bad `test-run`
  action, or a limit that is not a whole number of 1 or more).

Error lines come from the site's plain error text or from the command itself;
they never include the password or session cookie.

## Privacy page details (moved from the screen)

The Privacy page now speaks to staff in plain words: whether calls are
recorded and written out (from the real recording settings), that notes are
saved while typing, that sensitive details stay out of notes, and a clear
warning to use made-up data only until the organization confirms its
agreements. The technical details that used to be on that page are kept here
so nothing is lost:

- **Voice API Call Control mode**: live when live mode is on; demo in practice mode. With browser call audio on: "Calls ring and sound in the browser in this workspace." With it off in live mode: "Call audio stays on your configured phone. This workspace sends control requests." With it off in practice mode: "Calls use synthetic events. No phone or microphone is needed."
- **Browser call audio**: On — "Calls ring and sound in the browser. The browser asks for microphone access when you start the phone." Off — "Call audio never passes through the browser and no browser registers as a phone. The incoming-call ringer plays a local alert tone only; microphone access stays off."
- **Recording and transcription**: an admin can turn call recording and transcripts on in Setup. The transcript engine is chosen with `transcript-engine` below rather than on the staff Setup page. When on, recordings stay in the configured private bucket until the retention period ends and only supervisors and admins can play them from History. When recording cannot be turned on, the server log records `recording_not_setup` with the missing pieces (storage bucket, storage region, storage endpoint, storage login), and the screen says "Recording isn't set up on this system yet. Tell <contact>." The server settings behind this are `CC_RECORDING_BUCKET`, `CC_RECORDING_REGION`, `CC_RECORDING_ENDPOINT`, and `TELNYX_API_KEY` (also listed below).
- **Webhook signatures**: Enforced — "The server checks signed events." Permissive — "Configure the public key on the server before relying on webhook signatures."
- **Notes**: "Notes save as a draft while you type so a refresh keeps them. Finish wrap-up to submit the outcome and notes."
- **Staff phone credentials**: with browser call audio on — Not used: "Calls ring and sound in the browser; no staff phone number is needed." Off — External only: "Staff phones and SIP endpoints are managed outside this workspace. No browser registers as a phone."
- **Audio path**:
  1. Caller — "Dials the queue number from any phone."
  2. Telnyx Voice API — with browser call audio on: "Runs the menu and queue and streams the call audio."; off: "Runs the menu and queue, and joins the two calls."
  3. With browser call audio on: Softphone relay — "Passes the call audio to this workspace."; Browser softphone — "Calls ring and sound in the browser." With it off: Staff phone — "A regular phone, or a SIP desk phone over TLS and SRTP."
  - Browser call audio on note: "Calls ring and sound in the browser in this workspace. No staff phone number is used."
  - Browser call audio off note: "This workspace only sends commands. Call audio never passes through the browser; the only browser sound is the local incoming-call alert tone."
- **Compliance boundaries**: these are not claims of compliance.
  - BAA coverage: "The Telnyx BAA covers eligible Telnyx services, not this application, the computer, or the carrier hop to a normal phone number."
  - Application hosting: "Compute hosting needs its own coverage before any workload carries protected health information."
  - Evaluation use: "Use fictional data only. Confirm service eligibility, agreements, hosting, endpoints and carrier boundaries before any use with protected health information."

## Server settings mentioned here

- `CC_SUPPORT_CONTACT` — optional plain-text name or team to tell when the
  phone system is not working, or when recording isn't set up yet. Shown as
  `Tell <contact>` on Setup, on the Privacy and Call recording screens, and in
  `check`; without it, the fallback is the person who installed the system.
- `TELNYX_PUBLIC_KEY` — webhook signing key for live mode. When missing, live
  mode refuses unsigned webhook posts and the phone system reports not
  working.
- `CC_RECORDING_BUCKET`, `CC_RECORDING_REGION`, `CC_RECORDING_ENDPOINT`,
  and `TELNYX_API_KEY` — recording storage bucket, region, endpoint, and
  storage login. All four are required before recording can be turned on;
  their details are written to the server log as `recording_not_setup`.
- `CC_OPERATOR_PASSWORD` — shared site password for `/__login` (local and
  practice setups).
