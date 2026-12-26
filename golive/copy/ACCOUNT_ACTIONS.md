# Automatic and account actions, and the copy limit

This lists every place this program acts on its own without a person pressing
a button, with the file and line, and what limits it. When `COPY_OF_LIVE=1`,
anything not limited to the copy's own database/numbers is turned off.

| Action | Where (file:line) | What it does | Limit on live | On a copy (`COPY_OF_LIVE=1`) |
| --- | --- | --- | --- | --- |
| Startup housekeeping | `lib/startup.mjs:39` | Runs `runStartup` once when the app opens | Settings retention days; live mode only where noted | Retention stays (copy database only); see rows below |
| Test-run refresh and cleanup retry | `lib/startup.mjs:43-49` (`lib/test-runs.mjs:73`, `:330`, restore at `:196`) | Reads test-run state, retries failed cleanup, restores staff phones | Test run duration/max calls | **Off on a copy** (`lib/startup.mjs:41-49`); settle ticker also off at `:69` |
| Restart reconciliation | `lib/startup.mjs:64-66` (`lib/reconcile.mjs:39`) | Asks Telnyx for call status of possibly-open legs and confirms ended calls | Live calls with stored control ids | **Off on a copy** (`lib/startup.mjs:64`) |
| Clock/watch sweep | `lib/center/tick.mjs:209-212`, `:376-399` (watch client created `:389`; `lib/center/watch.mjs`) | At deadlines asks Telnyx for call status and can issue hangup/reconcile for missed hangup events | Active copy/live calls only; 1 request per leg per minute cache | Kept, but only calls created by the copy, whose numbers and 5 minute cap are enforced; account writes blocked |
| Webhook event cleanup | `lib/startup.mjs:68` (`lib/webhook-cleanup.mjs`) | Prunes old rows from the local `webhook_events` table | Batch limit 20, 250 ms wait | Kept; copy's own database only |
| Voice webhook inbound call | `lib/center/webhooks.mjs:275-285` | Accepts an inbound call, answers, plays IVR/gather, bridges, can record | Copy: `copyInboundRefusal` allowlist + per-version limits | Allowed only from/to `COPY_ALLOWED_NUMBERS`; live line refused; limits checked (`lib/copy-guard.mjs:288`) |
| Voice call commands (answer, speak, gather, bridge, hangup, DTMF, conference hold/mute, stream) | `lib/center/telnyx-commands.mjs:291`, `:301`, `:312`, `:355`, `:399`, `:422-425`, `:178` | Sends Telnyx Call Control actions for a call | Only for known calls/legs; destination dial gate below | Same; only copy calls can exist and dials are bounded |
| Outbound dial, transfer to outside number, callback dial | `lib/center/execute.mjs:99-114`; dial command `lib/center/telnyx-commands.mjs:204-261`; callback start `lib/center/lines.mjs:125-165`; supervisor dials `lib/supervisor-actions.mjs:131`, `:268` | Places a new call leg or transfers to a phone number | Destination validation, staff-phone guard, dial pace | Refused unless destination/from are allowed and limits are not reached (`copyDestinationRefusal`); `time_limit_secs` capped at 5 minutes (`lib/center/telnyx-commands.mjs:235-242`); supervisor/direct calls also pass `lib/telnyx-client.mjs` HTTP gate |
| Message send (SMS) | `lib/messages.mjs:95`, `:256` -> `lib/telnyx-client.mjs:312` | Sends an SMS through Telnyx | Consent/template/STOP checks and destination rules | Refused unless from and to are allowed (`copyRequestRefusal`); inbound webhook `lib/messages.mjs:393` only stores inbound/status and never auto-sends |
| Messaging webhook | `lib/messages.mjs:393` | Records inbound messages, STOP/CONFIRM, delivery status | Patient consent rules; no auto-reply send | Kept; copy database only, no automatic outbound message |
| Fax send | `lib/fax-engine.mjs:143` -> `lib/telnyx-client.mjs:309` | Sends an outbound fax | `email_transit` refused; from number/media required | Refused unless from and to are allowed; live line refused |
| Fax webhook | `lib/faxes.mjs:58`, media GET `:117-119` | Stores inbound fax media encrypted, updates status | No email transit; encrypted at rest | Kept; copy database only; no outbound send without allowlist |
| Recording start/stop | `lib/recording-engine.mjs:87`, `:111-113`, `:245`, `:267` | Starts/stops/deletes recordings on Telnyx and locally | Feature flag `CC_FEATURE_RECORDING`, consent required, retention days | **Off** (`assertFeature` refuses without `COPY_RECORDING_BUCKET`); HTTP `record_start` refused by `copyRequestRefusal`; retention deletes only rows in copy DB |
| Recording retention | `lib/retention.mjs:124` -> `lib/recording-engine.mjs:273` | Deletes expired recordings | `expires_at <= now` | No recordings on a copy; copy DB only |
| Data retention | `lib/retention.mjs:33` | Purges/redacts old ended calls, drafts, login attempts, drafts table | `settings.retentionDays` (default 30), `redactAfterDays` (default 7) | Kept; copy database only, no Telnyx account action |
| Number sync / voice app settings | Read-only list at `app/api/telnyx/setup/route.js:73-74`; write methods only declared in `lib/telnyx-client.mjs:143`, `:149`, `:152`, `:158` | No automatic number sync or voice-app writer exists in this version; setup only lists numbers/applications | None automatic | **All account writes refused** by `copyRequestRefusal` (`lib/copy-guard.mjs:523-568`) for phone numbers, credential connections, outbound voice profiles, call control applications, messaging profiles and fax applications; `POST /calls`, `/messages`, `/faxes`, `/calls/.../transfer` have their own allowlist checks |

## One exit point

- Center commands: `lib/center/execute.mjs:99-114` checks every `dial` command
  (outbound calls, transfers to an outside number, callbacks, supervisor dials)
  before dispatch. The Center passes the current snapshot usage (calls, active
  calls, seconds/dollars for the current `COPY_VERSION`) from
  `lib/center/send-deps.mjs`.
- Direct Telnyx HTTP requests: `lib/telnyx-client.mjs:51-60` calls
  `copyRequestRefusal` before any request is sent. It checks:
  `POST /calls` (to and from), `POST /calls/{id}/actions/transfer`,
  `POST /messages` (to and from), `POST /faxes` (to and from),
  `record_start` (recording must be off unless copy has own bucket), and
  account setup writes.
- `COPY_OF_LIVE=1` also refuses start in `instrumentation.js`,
  `lib/center/app.mjs:63-78` and `lib/center/edge/core.mjs:34-48` when the
  effective site/relay address is live or the database holds live-site rows.
- Limits (`lib/copy-guard.mjs:140`): at most 30 calls and 12 dollars per
  version, 4 calls at once, 5 minutes each. The 30th/4th call is allowed; the
  next is refused. Calls are labelled with `copy_version` when created
  (`lib/center/calls.mjs`, `lib/center/lines.mjs`) so raising `COPY_VERSION`
  starts a fresh budget.
