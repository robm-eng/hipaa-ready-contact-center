# Contact-center parity matrix

This matrix compares the Telnyx Voice Contact Center evaluation app with the public `team-telnyx/telnyx-contact-center-shared` reference. It covers the agent-phone and call-control behaviors requested for this evaluation. No reference source code, components, styles, or configuration were copied. The reference uses Telnyx WebRTC for browser audio, which is not HIPAA-eligible and is not used here.

Audio rules in this evaluation:

- Browser call audio is off. `Permissions-Policy` sends `microphone=(), camera=()`, and the workspace never registers a browser phone or asks for microphone access. The only browser sound is a local incoming-call alert ringer (plain `<audio>`, no `AudioContext`).
- Every screen is a control surface. Audio stays on the staff person's external phone or SIP endpoint via Telnyx Voice API Call Control, or on a PSTN callback bridge with a carrier hop.
- Telnyx WebRTC (`@telnyx/webrtc`, `TelnyxRTC`, mobile Voice SDKs) and `sip.js` are not used.
- Product calls keep recording, transcription, and Telnyx AI off. The separate fictional test caller keeps recording and transcript retention on for test review only; its calls use fictional data and never carry PHI.

## Requested parity behaviors

| Area | Behavior | Status | Where it lives |
| --- | --- | --- | --- |
| IVR | Answer inbound contact-center calls and play a spoken menu using Call Control `gather_using_speak` | Implemented | `lib/runtime.mjs`, `lib/ivr.mjs`, `lib/telnyx-client.mjs` |
| IVR | Route DTMF 1/2/3 to intake, referral, and nurse triage queues; 4 creates a callback and ends the call | Implemented | `lib/call-engine.mjs` (`routeIvr`), `lib/runtime.mjs` |
| IVR | Handle `call.dtmf.received` and `call.gather.ended` without double-routing stale or duplicate events | Implemented | `lib/runtime.mjs`, `lib/ivr.mjs` |
| IVR | Invalid or missing menu input gets one re-offer with a spoken retry prefix, then falls back to intake | Implemented | `lib/ivr.mjs`, `lib/call-engine.mjs` (`IVR_MAX_ATTEMPTS = 2`) |
| Bridge and hold | Create a Telnyx conference first, then join the second leg; hold, unhold, mute, and unmute use conference actions | Implemented | `lib/runtime.mjs` (`connectConferenceLegs`, `ensureConference`), `lib/telnyx-client.mjs` |
| Hangup | Hanging up either leg of an active call hangs up the other leg and clears the call | Implemented | `lib/runtime.mjs` (`call.hangup`), `lib/call-engine.mjs` (`hangup`) |
| Talk first and bring in | Put the caller on hold, offer the call to a colleague or outside number, talk privately, then send the caller, go back, or bring a colleague in for a three-way call | Implemented | `lib/transfers.mjs`, `lib/center/transfers.mjs`, `components/transfers/TransferScreen.jsx` |
| Send straight | Hand the caller straight to an available colleague or line; the caller waits on hold and every person who had a part saves an outcome | Implemented | `lib/transfers.mjs`, `lib/center/transfers.mjs`, `components/transfers/TransferScreen.jsx` |
| Agent Desktop | One transfer screen for talk first, send straight, bring in, outside number, go back, leave, and per-person outcomes; every press is a saved route action | Implemented | `components/transfers/TransferScreen.jsx`, `components/transfers/wire.mjs`, `app/api/calls/[id]/route.js` |
| Agent Desktop | Hold/resume, mute/unmute, DTMF tones, hang up, answer, and explicit Decline | Implemented | `components/workspace/Interaction.jsx`, `app/api/calls/[id]/route.js`, `app/api/calls/route.js` |
| Availability | Available, Busy, Away, Break, and Offline status selector; a change during a call becomes pending until disposition | Implemented | `components/workspace/Work.jsx`, `lib/call-engine.mjs` (`setAgentStatus`) |
| Routing | Shared staff endpoints keep a second call queued while one endpoint is on a call; declined offers skip agents sharing that endpoint | Implemented | `lib/call-engine.mjs` (`endpointBusy`, `pickAgent`, `rejectQueued`) |
| Queue monitor | Waiting, active, longest wait, and available/busy staff coverage per queue | Implemented | `lib/call-engine.mjs` (`queuesView`), `components/workspace/Operations.jsx` |
| Caller context | Caller ID and context panel for queued, active, and wrap-up calls, including direction, queue, menu choice, reason, and last DTMF | Implemented | `components/workspace/Interaction.jsx` |
| Callbacks | Create a callback manually or from a queued/IVR caller, start it as an outbound callback call, cancel, and complete or reset it after failure | Implemented | `lib/call-engine.mjs`, `app/api/callbacks/route.js`, `components/workspace/Work.jsx` |
| Outbound | Dial an outbound destination from Agent Desktop, cancel while dialing, and run the same active-call controls after answer | Implemented | `lib/call-engine.mjs` (`startOutbound`), `components/workspace/Interaction.jsx`, `lib/runtime.mjs` |
| Multi-call | A second inbound call waits while the only available shared desk endpoint is busy, then is offered when the first call is disposed | Implemented | `lib/call-engine.mjs` (`endpointBusy`, `offerQueuedCalls`) |
| Demo mode | All flows run with fictional `555` data and no Telnyx secrets | Implemented | `tests/demo-flow.test.mjs`, `tests/call-engine.test.mjs` |

## Reference behaviors deliberately out of scope

| Reference feature | Disposition | Reason |
| --- | --- | --- |
| Telnyx WebRTC browser and mobile softphones | Not copied | Not HIPAA-eligible under the Telnyx BAA. Browser audio is off; audio stays on the staff person's external phone or SIP endpoint over Voice API Call Control. |
| Recording and transcription | Not copied | Kept off for product flows. The separate fictional Telnyx AI test caller records its own fictional test calls and keeps transcripts so the operator can review them; product calls stay recording-free. |
| AI agents, copilots, vision, avatars, and video | Not copied | Kept off in the product app; the test caller is a separate fictional test tool. |
| Native chat, email, WhatsApp, and social channels | Not copied | Out of scope; patient messaging stays U.S. SMS with minimum-necessary templates. |
| Visual voice flow designer | Not copied | The evaluation exposes the fixed IVR menu and routing above only. |
| Skills-based routing administration and concurrency limits | Not copied | The evaluation uses fixed seeded skills, one call at a time on shared endpoints, and queue definitions in code. |
| Contact-center admin console, billing, and user management | Not copied | Hosted access stays behind the single operator login gate. |
| Recording controls and playback | Not copied | No recording is enabled, stored, or offered in the app. Only the separate fictional test caller records its own test calls into owner-only review files. |
| Device moves and call handoff between phones/apps | Not copied | Audio stays on the chosen external phone or SIP endpoint; the browser is a control screen only. |

## Audit notes

- The reference's Consult flow parks the original caller and keeps the transfer dialog open while the consultant is being established. This evaluation uses the shared transfer screen: talk first keeps the caller on hold during private talk and offers Send, Go back to caller, or Leave; bring in adds a colleague to a three-way call; send straight hands the caller off without private talk. Leg switching between parked caller and consultant is not implemented because the agent's phone is the Call Control-controlled desk or callback leg rather than a WebRTC media session in the page.
- Transfer to Contacts and AI Agent destinations are represented by the manual number or desk address target and the seeded agent and queue lists. A separate contact picker is not implemented.
- Skills-based routing in the reference is configurable per queue. Here skills and proficiency weights are fixed in seed data; the same proficiency ordering and shared-endpoint guard are applied when choosing an agent.
- Every call path remains on Call Control voice commands to an external phone or SIP endpoint, with Programmable Fax and U.S. messaging parked behind `NEXT_PUBLIC_EVAL_EXTRAS=1`. No self-hosted media, browser audio, or Telnyx WebRTC product was added.
