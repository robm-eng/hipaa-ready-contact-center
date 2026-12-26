# Workspace browser regression

Use a fresh checkout with fictional seed data and no .env files, runtime bindings or provider credentials. Install locked app dependencies with npm ci. Run the app from the repository root in a dedicated terminal.

Pick a port in the swarm range 3100–3199; do not use 3000, 3010, 3011, 3014, or 3027.

```sh
env -i PATH="$PATH" HOME="$HOME" NEXT_TELEMETRY_DISABLED=1 CC_LOCAL_DB_PATH=:memory: ./node_modules/.bin/next dev --webpack -H 127.0.0.1 -p 3105
```

The tests use Playwright Core, Chromium and axe-core as standalone QA tools. Supply these outside the app. Set NODE_PATH to their node_modules folder and CHROMIUM_PATH to your Chromium executable. Use a second terminal from the repository root.

```sh
set -e
suite="$PWD/tests/workspace-browser"
artifacts="$(mktemp -d)"
cd "$artifacts"
for check in flow recovery multi views tour configured ringer dial
do
  node "$suite/$check.cjs"
done
echo "$artifacts"
```

Set `WORKSPACE_ORIGIN` to the chosen port's origin (defaults to `http://127.0.0.1:3105`; override it for another port in 3100–3199).

The suite checks for demo mode and refuses browser requests to other origins and legacy phone APIs. It mutates local sample calls and callbacks. Stop the dedicated server to discard the in-memory database. Run the suite once per fresh instance. To inspect the gated evaluation screens, repeat only views.cjs with NEXT_PUBLIC_EVAL_EXTRAS=1 on a separate fresh start.

`reports.cjs` needs its own demo server with person login, a local SQLite file filled by `CC_LOCAL_DB_PATH=.data/reports-demo.sqlite node scripts/reports-demo.mjs`, and three accounts: admin, supervisor `maya` with staff id `agt_maya` (the script defaults to `maya`/`maya-password-1`), and agent `agent` (`agent`/`agent-password-1`). Create them with `/api/auth/first-admin`, `/api/people`, `/api/auth/sign-in` and `/api/auth/change-password` while the server runs with `CC_PERSON_LOGIN=1`. Run it from the repository root with `WORKSPACE_ORIGIN`, `NODE_PATH` and `CHROMIUM_PATH` set (for example `node "$suite/reports.cjs"`). It checks every 30-day summary button, paging, open call, back scroll, quick period presses, an incoming call answered while a list is open, and the agent 403s; it places one fictional test call and cleans it up.

- flow exercises inbound and outbound actions, duplicate clicks, note retention through failed saves, starting and cancelling an outside transfer, a straight transfer to a line and callbacks.
- recovery injects HTTP errors and checks the operator views, keyboard navigation, history, stale state, expiry and setup recovery.
- multi uses two isolated browser contexts to test reassignment, reconnection, a refused and then accepted line transfer, cross-view controls and presence.
- views saves screenshots and checks document width. It scans desktop, narrow and dark states with axe.
- configured checks a mocked live-mode snapshot, blocked sample dial, setup errors, 320 px layout and CSS zoom with writes intercepted.
- tour substitutes fictional state snapshots in Chromium for repeatable screenshots and checks that queue metrics lead to the corresponding interactions.
- ringer enables the local alert tone, remembers volume/ringtone across reloads, rings only the offered agent, keeps one ringing tab when two tabs are open, shows the banner and flashing title on every page, stops on answer and decline, honours mute, and shows the blocked-sound warning.
- dial checks the number box label, fixed-height help line, quiet +1 prefix, caret insert and delete over punctuation, paste with hidden characters and en dashes, Enter on an incomplete number, contact pick, 375 px stacking, and a keyboard-only pass over the dialpad.
- reports checks the Reports summary and call lists at 1440 and 375 (alignment, overflow, sticky column, focus ring), every 30-day number opens a matching list, first/middle/last pages, call detail for an older call, Back scroll and focus restoration, fast period presses, an incoming call answered while a list is open, and that an agent has no Reports nav and gets 403.

These checks do not establish provider behavior, server-side role isolation, audio quality or assistive technology conformance.
