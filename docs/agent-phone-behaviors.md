# Agent phone behavior list (reference review)

Reviewed the public `team-telnyx/telnyx-contact-center-shared` repository for the agent-phone behaviors only. No source code, components, styles, or configuration were copied. The reference app uses Telnyx WebRTC for its softphone, which is not HIPAA-eligible and is not used in this evaluation.

This list describes what an agent phone does in that reference so the Telnyx Voice Contact Center workspace can be compared against it. The current product keeps audio on the staff person's external phone or SIP endpoint and never opens a browser phone or microphone. The earlier browser Test Desk described in archived evaluation notes has been removed.

## Behaviors in the reference agent phone

### Phone choice and readiness

1. The agent chooses where audio plays: the computer, a desk phone or SIP phone, or a reachable mobile device.
2. The phone shows whether the selected device is ready before a call can be placed or answered.
3. The phone reports a headset or device status indicator next to the active call controls.
4. The phone can copy its SIP address for desk-phone or external registration.

### Call display

5. The phone shows the active call, its party, and the call state: ringing, calling, connected, held, or ended.
6. The phone shows a running call timer after the call connects.
7. The phone keeps the active call visible in a floating panel while the agent works in other screens.
8. The floating panel can be hidden and reopened from the agent screen.
9. The panel can be dragged and stays clamped inside the browser viewport when the window resizes.
10. The panel shows "On Hold" while the call is held.

### Call controls

11. Answer an inbound call.
12. Hang up an active, ringing, or held call in one action.
13. Mute and unmute the microphone.
14. Hold and resume the call.
15. Transfer the call to another number or extension.
16. Open a dial pad, type a number, and place an outbound call.
17. Send DTMF tones to an automated menu while the call is connected.
18. Show the keypad only when the agent opens it; collapse it when the agent closes it.

### Agent availability and routing

19. The agent sees and sets availability: Available, Busy, Away, Offline, or Break.
20. Availability can be tied to whether a phone device is ready.
21. Incoming calls are routed to an available agent with the right skills and queue membership.
22. The agent can belong to queues and handle a configured number of concurrent calls.
23. The agent can have an extension or phone number on the profile.

## How this evaluation maps the list

### On the external-phone workspace now

- Call state, party, and running timer; active call context stays pinned across tabs with **Hold**/**Resume**, **Hang up**, and **Return to call**.
- Answer, explicit Decline that re-offers the caller to the next skilled agent, and callback offer for waiting callers.
- Hold and resume, mute and unmute, DTMF tones, hang up, and cold or warm transfer with complete and cancel.
- Dial pad and contact search for outbound calls, with refusal of reserved `555` sample endpoints in live mode.
- Transfer destinations cover queues, available agents, and a manual phone number or SIP address. Warm consult is offered for agents and manual targets, not queue transfers.
- Available, Busy, Away, Break, and Offline availability; a status change during a call or wrap-up becomes the pending status applied after wrap-up.
- Offers are owned by one staff person; declined offers are re-offered to the next skilled agent, and shared staff endpoints hold a second call queued until the first call is disposed.
- Required disposition and notes in after-call work; wrap-up keeps the staff person Busy until the outcome is saved.
- Audio stays on the staff person's external phone or SIP endpoint; the browser is the control surface. Telnyx conferences back bridge, hold, and mute so the controls stay reliable.
- Setup shows one plain **Phone system** line, then **People**, **Roles**, **Lines** (who answers each line, limits, and **Ring free staff automatically**), **Phone menu**, **Number customers see**, **Call recording**, and **Activity log**. Each part appears only for people with the matching permission; technical checks live in `docs/INSTALL.md`.

### Deliberately not copied into this evaluation

- Telnyx WebRTC or any browser calling SDK, including `sip.js` and a browser softphone.
- Username/password, Google, GitHub, or Facebook login from the reference; hosted access here uses the operator-only login gate.
- Video AI, vision, avatars, camera or screen analysis.
- Native chat and email channels.
- Visual voice flow designer.
- Skills-based routing engine and agent-concurrency administration.
- Call recording and transcription in product flows. The separate fictional Telnyx AI test caller keeps recording and transcript retention on for test review only; its calls use fictional data, post-conversation processing stays off, and product calls stay recording-free.
- AI assistant features in the product app.

## Source and scope

The reference repository is used only to keep this behavior list honest about what an agent-facing phone normally offers. The evaluation stays on its own Next.js app, own schema, own operator gate, and external phone or SIP endpoints over Telnyx Voice API Call Control.
