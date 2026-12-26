# Hosted call map

Who may call whom in the hosted contact center, what is waited on, and the
time limit on each hop. Code home for actor stubs and order checks:
`lib/center/edge/actor-calls.mjs`.

## Rules

- Fixed order: `function/site -> Sender -> Center` and
  `function/site -> Sender -> Room` (front door counts as site).
- A waited call goes downward only. Center and Room wait for no other actor.
  The only waits inside Center are its own storage and SQL looks; every SQL
  look is capped at 2 s (`CENTER_SQL_LOOK_TIMEOUT_MS`).
- Everything that is not a downward waited call is a tell: started, never
  awaited, errors caught. Center's alarm and `BackgroundResult` tell Sender
  `ensureAlarm` this way.
- Background work runs downward: Sender awaits `Center.background` for the
  handed-out checks/changeover and awaits `Center.backgroundResult` with the
  results. Center never waits on Sender, so there is no wait circle.
- An upward waited call throws in tests (`ACTOR_WAIT_UPWARD`) and is logged
  (`actor_call_upward_skipped`) and skipped live.
- `idFromName`/`get` on an actor binding is used only in
  `lib/center/edge/actor-calls.mjs`. Center and Room never await an own-site
  fetch; Room app events are background work.
- Reads design: the hosted Center decides and saves every change
  (`press`/`submit`). The site keeps one records copy in memory, syncs it with
  `Center.changes` before each read, and builds page answers locally with
  `answerQuestion`; site page reads do not call `Center.ask`. `Center.ask`
  remains for Sender hooks and the relay `/ask` route.

## Call table

"Waited inside actor turn?" means the caller's actor turn holds while awaiting
the reply. Calls made by the site/function or relay front door run outside any
actor turn, so they are "no" even though HTTP waits for the answer.

| From.call | To.call | Waited inside actor turn? | Time limit | Notes |
| --- | --- | --- | --- | --- |
| site route `app.ask(name, args)` | `Center.changes` sync, then local `answerQuestion` on the site copy | no (site/function turn waits on Center for the sync) | 5 s per `/changes` attempt (`createRemoteApp` `timeoutMs: 5000`); no retry; reads in the same tick share one sync and a new read waits for a sync started after it | Signed POST `/changes` with `{since, epoch}` returns full or incremental records plus version/epoch/switches/config; the site applies it and answers `state`, `snapshotWithHistory`, `finishedState`, `callWithLegs`, `callbacks`, `people`, `staffProfiles`, `loginRecord`, `session`, `call`, `queue`, `agent`, `bootstrapLines`, `pendingHistory` locally (history questions read the history store). No Center read turn per page question. |
| site route `app.submit(event)` | `Center.submit` | no | 5 s per attempt, one retry on transport / 5xx / 429 / bad 5xx reply | Signed POST `/submit`; the body carries the site sync cursor `{since, epoch}` and the reply includes the sync delta applied to the site copy. Center decides and saves the change. Used by webhooks, sign-in/access, presence, lines, routing, recording settings, clinicians, AI assist, etc. |
| site route `app.press(args)` | `Center.changes` (first sync if switch status unknown) then `Center.press` | no | 5 s for `/changes` (no retry); 5 s for `/press` with one retry | `press` syncs the site copy and feature switches when not yet known, refuses a switch mismatch before pressing, then posts `/press` with the sync cursor. Center decides and saves the change; the reply applies the sync delta and local press state to the site copy. Answer, hangup, hold/unhold, mute, dtmf, dispose, transfer actions, callback actions, draft save/delete all use this path. |
| site route `app.changes` / `subscribe` | `Center.changes` | no | 5 s per poll; poll every 500 ms | Read-only change polling through the same sync-for-read path; no retry on failure (next poll retries). |
| `front.deliverSound` | `Room.applyControl` | no (front turn, outside Room) | 150 ms (`SOUND_WAIT_MS`) | Front door sends relay `sound` rows side by side and stops waiting at 150 ms; slow/failed rooms are left for Sender retry. |
| `front.wakeSender` | `Sender.kick` | no | none (tell, not awaited; errors caught) | After `/submit` and `/press` replies. `kick` saves its backstop alarm then starts `runAndArm` in the background. |
| `front` relay HTTP `/v1/rooms/:room/control` | `Room.applyControl` | no | no app timeout (platform actor method limit 30 s) | Relay front door authenticates control headers, then awaits room reply. |
| `front` relay HTTP `/v1/rooms/:room/stats` | `Room.stats` | no | no app timeout (platform method limit 30 s) | Signed stats read. |
| `front` relay WebSocket `/v1/browser/:room` | `Room.reserveJti`, then `Room.fetch` | no | no app timeout (platform method limit 30 s); socket stays open | Browser token checked at front door, jti reserved in room, then room handles upgrade. |
| `front` relay WebSocket `/v1/telnyx/:room` | `Room.fetch` | no | no app timeout; socket stays open | Telnyx signature checked at front door, then room attaches media stream. |
| `front` relay `/submit`, `/press`, `/ask`, `/changes` | same as site route to `Center.*` | no | site client's 5 s (front to Center has no app timeout; platform method limit 30 s) | Relay function forwards Center routes to `centerFetch`. The new site uses `/changes`, `/press` and `/submit`; `/ask` remains for Sender hooks and compatibility. |
| `front` `/health` | `Center.health`, `Sender.health` | no | no app timeout (platform method limit 30 s) | Each workload health call is awaited with `waitActor`; missing binding or error returns `ok:false`, never throws. |
| `Center.alarm` / `Center.backgroundResult` | `Sender.ensureAlarm` | no (tell, unawaited) | none (not waited) | Center checks `core.work(now)` for unsent commands/history and `backgroundResult` tells Sender when commands were queued; turn not held. Sender sets alarm now+1 s only when none is stored. |
| `Center.ask` history reads (`snapshotWithHistory`, `finishedState`, `callWithLegs`, `callbacks`, `pendingHistory`, etc.) | SQLDB history store `read` / `readAll` / `readFiltered` / `readWindow` | yes (Center turn) | 2 s hard cap (`CENTER_SQL_LOOK_TIMEOUT_MS`) | Center read turns used by Sender hooks and relay `/ask`; on timeout returns `[]` and logs `center_sql_look_timeout`, the turn answers live state and the next turn looks again. Site pages answer these questions on the site copy with the site history store after `/changes` sync. |
| `Center.press` draft read | SQLDB history store `read` | yes (Center turn) | 2 s hard cap | Only for `draft.save`/`draft.delete` on a call not in live records. |
| `Center` alarm / runDue changeover look | SQLDB `changeover_requests` + `center_records` queries (`prepare`/`bind`/`all`/`batch`) | yes (Center turn) | 2 s hard cap (`CHANGEOVER_LOOK_TIMEOUT_MS`); next look 15 s active, 5 min after 1 h idle; import part next 1 s; row step 25 ms | `pollChangeover` is skipped if no changeover binding (`env.DB`). A timeout keeps the next look later, never blocks due work. |
| `Center` constructor copy-guard query | SQLDB history store `query` | yes (constructor turn) | 2 s hard cap; throws `CENTER_SQL_LOOK_TIMEOUT` (504) | Only when `COPY_OF_LIVE=1`. |
| `Center` constructor / alarm storage | `ctx.storage` (`get`, `getAlarm`, `setAlarm`, `deleteAlarm`) | yes (Center turn) | no app timeout (platform storage / 30 s blockConcurrencyWhile) | Constructor loads state and arms earliest stored deadline only. |
| `Sender.kick` / `Sender.alarm` / `Sender.runAndArm` -> `Center.work` | `Center.work` | yes (Sender turn) | 10 s (`CENTER_CALL_TIMEOUT_MS` / `withStepTimeout`; backstop uses 10 s) | Single call used for arming and backstop decisions. |
| `Sender` send loop -> `Center.due` | `Center.due` | yes (Sender turn) | 10 s (`withStepTimeout(..., 1e4)`) | Returns rows due to send or fail. |
| `Sender` backstop -> `Center.runDue` | `Center.runDue` | yes (Sender turn) | 10 s (`withStepTimeout(..., 1e4)`) | Runs Center tick when Center deadline is overdue past 2 s. |
| `Sender` -> `Center.beginSend` | `Center.beginSend` | yes (Sender turn) | no app timeout (platform method limit 30 s) | Claims an at-most-once command. |
| `Sender` -> `Center.markResult` | `Center.markResult` | yes (Sender turn) | no app timeout per call; save retries 3 attempts with 5 ms / 10 ms delays, flush retries once per later run | Failed result saves are retried from memory; never logged with secrets. |
| `Sender` background hook -> `Center.background` / `Center.backgroundResult` | `Center.background`, `Center.backgroundResult` | yes (Sender turn, downward) | 20 s hook ceiling (`HOOK_CALL_TIMEOUT_MS`) | `createCenterBackgroundHook` takes the handed-out checks (with their id and 15 s deadline) and a due changeover look, runs relay/watch checks and changeover in the Sender turn, then returns results tagged with the hand-out id. Stale ids are ignored by Center. No Center turn waits on Sender. |
| `Sender` history hook -> `Center.ask("pendingHistory")`, `Center.submit` (`history.written`), `Center.ask`/`submit` follow-ups | `Center.ask`, `Center.submit` | yes (Sender turn) | 20 s hook ceiling (`HOOK_CALL_TIMEOUT_MS`); no per-call timeout | Hook is `createHistoryDueHook`; a timeout logs `sender_due_hook_failed` and backs off. |
| `Sender` recording hook -> `Center.ask("recordingPendingRows")`, `Center.submit` (`recording.settings`, `recording.*`) | `Center.ask`, `Center.submit` | yes (Sender turn) | 20 s hook ceiling | Same hook ceiling. |
| `Sender` supervision hook -> `Center.ask("supervisionSweep")`, `Center.submit` (`supervision.reap`/`supervision.reconcile`) | `Center.ask`, `Center.submit` | yes (Sender turn) | 20 s hook ceiling | Hosted sweeper asks only when a Center change marked supervision work dirty or its durable `nextSweepAt` is due; Sender state (`__sender_supervision`) keeps `dirty`/`knownWork`/`nextSweepAt`/`lastFullSweepAt` across eviction. Local sweeps read records directly and are unchanged. |
| `Center` change -> `Sender.noteSupervision` | Sender `noteSupervision` | no (tell, unawaited) | none (not waited) | Hidden `supervisionChanged` flag (non-enumerable, off the wire) is set only when a call's `supervision` list or a pending `supervision.*` audit row changes; Center tells Sender except for change types the Sender itself submits (`supervision.reap`, `supervision.reconcile`, `history.written`, `outbox.*`, `center.meta`, `recording.settings`, `records.import*`). Sender marks durable `dirty` and arms its alarm at now+1 s at most; no Center turn waits on Sender. Startup discovery: Center tells Sender once (stored marker `__center_supervision_hint`) only when saved supervision sessions or pending `supervision.*` audit rows exist. |
| `Sender.execute` -> `Center.ask("sendDeps")` | `Center.ask` | yes (Sender turn) | 2.5 s whole-row execute timeout (`DEFAULT_TIMEOUT_MS=2500`) | `sendDeps` runs inside the timed execute race; the race does not abort the underlying request. |
| `Sender.execute` relay command (with `ROOMS` binding) | `Room.applyControl` | yes (Sender turn) | no own timeout; bounded by 2.5 s execute race (platform 30 s) | Non-2xx or `{ok:false}` becomes `RELAY_CONTROL_FAILED`; `relay_warm` failures are logged and ignored. |
| `Sender.execute` relay command (no `ROOMS` binding) | Relay HTTP `/v1/rooms/:room/control` via `sendRelayControl` | yes (Sender turn) | 8000 ms per attempt + one immediate retry; bounded by 2.5 s execute race | Legacy fallback only when no `ROOMS` binding; needs relay secret. |
| `Sender.execute` Telnyx commands | Telnyx Voice API (`dial`, `answer`, `bridge`/conference, `speak`, `gather`, `hangup`, `hold`/`unhold`/`mute`/`unmute` conference, `sendDtmf`, recording pause/resume/start/stop, `playback_stop`, `gather_stop`, `stream_stop`, `streaming_start`) | yes (Sender turn) | 2.5 s whole-row execute race; `streaming_start` has a 10 s `AbortSignal` timeout; custom storage credentials 10 s; other requests have no individual abort timeout | A timed-out request can still complete on the Telnyx side; sender records an unknown result and reconciles via webhook/outbox. |
| `Sender` recording hook minute job / transcribe | Telnyx API and storage; SQL recording rows via `lib/db.mjs` | yes (Sender turn) | 20 s hook ceiling | Recording settings refresh is once a minute at most. |
| `Sender` history hook writer storage | SQLDB history `write` / `read` readback | yes (Sender turn) | 20 s hook ceiling (no 2 s cap on this path) | Writer batches 25 rows, reads them back, then submits `history.written`. |
| `AudioRelay` room constructor / first method `_room()` | `ctx.storage.get("room")` | yes (Room turn) | no app timeout (platform storage / 30 s method limit) | Restores one room snapshot once; room state saves use background `ctx.storage.put("room")`, one in flight, never awaited by requests. |
| `AudioRelay` room `postAppEvent` | Site HTTP `POST /api/softphone/relay-events` (background) | no (background, never awaited) | config resolve 5 tries × 3 s within 15 s total; 3 delivery attempts with 150 ms / 300 ms waits; no per-fetch timeout | Room never waits on the site; failures log `app_event_failed` and bump `appEventsFailed`. |
| site webhook `/api/telnyx/voice/webhook` | `Center.submit(webhook.voice)` | no (site turn waits on Center) | 5 s + one retry | Telnyx signature verified before submit; Telnyx delivers webhooks and retries on 5xx/timeout. Recording callbacks arrive as voice webhook events (`call.recording.error` -> `call.recordingError`). |
| site webhook `/api/softphone/relay-events` | `Center.submit(relay.event)` | no (site turn waits on Center) | 5 s + one retry | Signed with relay secret; duplicate `id` ignored by Center dedupe. |
| site `/api/health` / relay `/health` | `Center.health`, `Sender.health` (relay path) | no | no app timeout (platform method limit 30 s) | Site `/api/health` is local; relay `/health` reports both actor workloads plus config presence. |

## Paths

### Page read (reads design)

1. Browser loads a site page or route; the route calls `app.ask(name, args)`
   on the site copy (see the call table).
2. Remote `ask` syncs the copy first: signed POST `/changes` with
   `{since: copyVersion, epoch: copyEpoch}`. Reads in the same tick share one
   request; a read that starts during a request waits for a fresh one.
3. Relay front `/changes` -> `centerFetch` -> `Center.changes` returns full
   records or incremental records/removed keys plus version, epoch, switches
   and config. A lower-version old-epoch reply is ignored; an epoch change asks
   for full records again.
4. The site applies the sync to its one records copy, then answers the
   question locally with `answerQuestion` (history questions use the history
   store) and returns the page payload. Center decides and saves changes; the
   site builds the page.

### Sign-in

1. Browser `POST /api/auth/sign-in` (site route).
2. `ensurePeopleReady()` -> `ensureApp()` returns the signed remote app
   (`createRemoteApp`, 5 s per request).
3. `getLoginRecord(username)` -> site `app.ask("loginRecord")` -> syncs the
   site copy through `/changes`, then reads the login record from that copy
   (no Center read turn).
4. Password verified on the site. `signInPerson()` ->
   `submitPeopleEvent({type:"access.signIn"})` -> site `app.submit` -> Center
   turn decides and saves the attempt/session and returns result plus sync;
   site sets the session cookie.
5. No Sender or Room wait in the sign-in turn. Center alarm later tells Sender
   `ensureAlarm` if there is unsent work; site `press` paths wake Sender with a
   tell.

### Answer

1. Browser answer -> site calls `app.press({event: {type:"call.answerQueued"...}})`
   (or `call.acceptAgentLeg`). Remote `press` syncs the site copy and switch
   status through `/changes` when not yet known (5 s), then posts `/press` with
   the sync cursor (5 s + one retry).
2. Relay front `/press` -> `centerFetch` -> Center `press` turn: event applied,
   saved command rows created, Center alarm stored, `commandIds` returned;
   reply also carries the sync delta the site applies to its copy.
3. Front awaits `deliverSound` to `Room.applyControl` (max 150 ms) for relay
   sound rows, then tells `Sender.kick` (not awaited) and replies to the site.
4. Sender `kick` saves a backstop alarm now+1 s and runs `runAndArm` in the
   background. `alarm` path: `Center.work` (10 s) <- Sender -> arm. Sender send
   pass: `Center.due` (10 s), `Center.beginSend`, `execute` (2.5 s race:
   `Center.ask("sendDeps")`, Telnyx answer/bridge calls, relay commands to
   `Room.applyControl`), `Center.markResult`; follow-ups `Center.submit`;
   `Center.work` (10 s) to arm. Hooks (`pendingHistory`, recording) run under
   the 20 s hook ceiling.
5. Telnyx webhooks (answered/bridged) -> site voice webhook -> `app.submit`
   (5 s + retry) -> Center turn decides and saves; reply sync updates the site
   copy. Front delivers any sound to Room (150 ms) and tells Sender `kick`.

### Hangup

1. Browser hangup -> site `app.press({event:{type:"call.hangup"...}})`.
2. Center press turn creates the hangup command and related relay controls,
   stores the alarm, returns sound.
3. Front delivers sound (150 ms), tells Sender `kick`, replies.
4. Sender turn sends Telnyx `hangup` inside the 2.5 s execute race, records
   result via `markResult`; follow-ups update Center.
5. Telnyx `call.hangup` / hangup webhook arrives -> site voice webhook ->
   `Center.submit(webhook.voice)` (5 s + retry) -> Center moves the call to
   ended/transferred and opens wrap-up. Finished rows are written by the Sender
   history hook (SQL write/readback under 20 s hook ceiling), then
   `Center.submit(history.written)` removes pending rows.

### Hold / unhold

1. Site `app.press({event:{type:"call.hold" | "call.unhold"...}})`.
2. Center turn creates a `relay_control`/hold command and outbox row.
3. Front delivers the sound row straight to Room `applyControl` (150 ms),
   tells Sender `kick`. Room applies hold frame/gate locally and never calls
   back up during the turn.
4. Sender executes the saved control (Room `applyControl` waiter, or Telnyx
   `holdConference`/`muteConference` when a conference exists) inside 2.5 s,
   then `markResult`. Center follow-up `call.confirmControl` settles the
   pending hold/mute state.

### Transfer

1. Site `app.press` with `transfer.start` (and later `transfer.bringIn`,
   `transfer.answer`, `transfer.decline`, `transfer.cancel`,
   `transfer.sendNow`, `transfer.goBack`, `transfer.back`, `transfer.take`,
   `transfer.leave`, `transfer.hangUp`, `transfer.saveOutcome`).
2. Each press is a Center turn over the 5 s remote client path (plus one
   retry); Center stores transfer state, creates dial/bridge/relay commands,
   and returns `commandIds`/sound.
3. Front delivers relay sound to Room (150 ms) and tells Sender `kick`.
4. Sender `execute` (2.5 s race) asks Center `sendDeps` inside the execute
   race, calls Telnyx dial/bridge/hold/leave/hangup and Room
   `applyControl` for consult/outside legs, then marks result. Held/ringing
   transfer deadlines are Center alarm work; Center alarm tells Sender
   `ensureAlarm` unawaited when commands/history wait.
5. Consult/agent answer or hangup comes back as Telnyx webhooks -> site
   `Center.submit(webhook.voice)` (5 s + retry); room events come back
   background -> site relay-events -> `Center.submit(relay.event)` (5 s +
   retry).

### Alarm

1. Center alarm turn: `core.alarm(now)` -> `tick` due work + changeover poll
   (SQL look capped 2 s) -> `storeAlarm(nextAt)` (storage set/delete) ->
   `wakeSenderForWaitingRows`: `core.work(now)`; if `hasCommands` or
   `hasHistory`, **tell** Sender `ensureAlarm` (unawaited, errors caught) ->
   reset backoff.
2. Sender alarm turn: `runAndArm` -> settings -> `sender.runOnce`: backstop
   tick (`Center.work`/`Center.runDue`, 10 s each), `Center.due` (10 s),
   `beginSend`, `execute` (2.5 s), `markResult`, due hooks (20 s each), arm
   (`Center.work` 10 s) -> storage alarm set/delete. Failure uses alarm backoff
   (30 s -> 300 s) and sets fallback alarm.
3. Sender `ensureAlarm` (tell target): reads `ctx.storage.getAlarm`; only when
   none is stored sets now+1 s. It never touches an existing alarm/backoff.
4. Sender `noteSupervision` (tell target): saves durable `__sender_supervision`
   with `dirty: true` and arms the alarm at now+1 s or keeps an earlier one.
   Its due hook never asks Center while `dirty` is false and the durable
   `nextSweepAt` is not due, so idle wakes add no `supervisionSweep` turns.
5. No alarm path waits upward: Center tells Sender, Sender waits only on
   Center, Room has no alarm.

### Constructor after restart

1. Center constructor: warm settings cache (background env read), call
   `createCenterCore` (`openCenter` loads records from `ctx.storage` through
   `ActorStore`; `assertCopyStart`; `assertCopyDatabase` only when
   `COPY_OF_LIVE=1` with 2 s SQL cap), then `armFromState`: `core.wakeAt(now,
   {starting:true})` -> earliest stored deadline, changeover next look
   now+1000 when `env.DB` present, and now+1000 when records contain unsent
   commands or history rows -> `ctx.storage.setAlarm`/`deleteAlarm` ->
   `noteStoredAlarm`, backoff reset. Entire ready work is under the platform
   30 s `blockConcurrencyWhile` budget; **no due work, no awaited Sender call,
   no Room call**. Startup discovery: when saved records hold a call
   `supervision` entry or a pending `supervision.*` audit row, Center sets
   `__center_supervision_hint` once and sends an unawaited tell to Sender
   `noteSupervision`; with no supervision work it adds no tell and no turns.
2. First Center alarm after restart runs the normal alarm path and, if
   commands/history remain, tells Sender `ensureAlarm`.
3. Sender constructor only warms settings; no storage read, no alarm, no
   Center call. Its supervision sweeper state (`__sender_supervision`) is read
   on the first Sender turn that needs it, so dirty/known work survives actor
   eviction. First front `kick` sets alarm now+1000 if missing/later and
   starts `runAndArm` in the background. `ensureAlarm` from Center sets
   now+1000 only if no alarm exists.
4. AudioRelay constructor builds no room and reads no storage. First room
   method (`applyControl`, `stats`, `reserveJti`, `webSocket`) calls `_room()`,
   which reads `ctx.storage.get("room")` once, builds `RelayRoom`, prewarms
   config in the background, then serves. State writes are background
   `ctx.storage.put("room")` with at most one in flight.

### Changeover

1. Releaser writes an open row in SQL `changeover_requests`.
2. Center alarm/runDue -> `pollChangeover(at)` -> `processChangeoverRequests({
   db: env.DB, center, now })` awaited inside Center turn with a 2 s hard cap.
3. On timeout: remember next look at `at + pollDelay(at)`, return no result,
   keep due work moving. On result: check/export/import steps run in the same
   Center turn (export writes and verifies `center_records`; import submits
   `records.import` steps into the local Center and may abort staging), then
   remember next look. Look delay is 15 s while active (first hour / recent
   row) and 5 min after an hour with no new row; import parts wait at least
   1 s before the next turn; row step delay is 25 ms.
4. No Sender, Room, or site call is awaited in this path. A copy of live
   (`COPY_OF_LIVE=1`) runs the constructor copy-guard SQL check under the same
   2 s cap.

## What is deliberately not waited

- Center -> Sender `ensureAlarm` and `noteSupervision` are tells; Center
  never holds a turn for Sender.
- Front -> Sender `kick` and `ensureAlarm` are tells; HTTP replies do not wait
  for sending.
- Room -> site `/api/softphone/relay-events` is background (config resolve,
  retries, and delivery all happen after the room turn returns; failures are
  counted, not thrown).
- Sender `kick` returns before its background `runAndArm` finishes; the
  cooldown/active-row set prevents duplicate sends across overlapping runs.
- Site routes and the relay front door wait on actor calls from outside actor
  turns; nothing inside an actor turn waits on the site or front door, and
  nothing in Center or Room waits on another actor.
