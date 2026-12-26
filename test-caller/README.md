# Test caller

This folder is a test tool. It is not part of the Contact Center product.

It creates, or reuses, one Telnyx AI assistant named `Contact Center Test Caller`. By default that assistant calls the contact-center number `+1 (202) 867-5300`, follows the phone menu to intake, and pretends to be Jordan, a fictional caller. You answer on the external staff phone configured in the workspace and talk to Jordan there. Use `--scenario=direct` to call the former test-desk number `+1 (202) 867-5303`, or `--scenario=referral` or `--scenario=callback` for those menu choices.

Test-only exception: recording, conversation data retention, and speech-to-text transcription (`deepgram/flux`) are enabled on this fictional Telnyx AI test assistant only, so the operator can inspect test calls. Recording audio and transcripts are saved under `test-caller/reviews/` (owner-only and gitignored) when available. Post-conversation processing stays off. Product Voice API, fax, SMS, demo, and live contact-center calls stay recording-free. The assistant's instructions forbid medical details. Do not use it with real patient information. Telnyx AI stays out of the product app.

The caller number is `+1 (202) 867-5302`, already on the account. The script does not use `+1 (202) 867-5304` (left untouched on `Telnyx Voice Dialer`), does not move the desk or contact-center numbers, and does not buy or port a number.

From the project folder, with `TELNYX_API_KEY` in `.env`:

```bash
node test-caller/call-desk.mjs --setup
node test-caller/call-desk.mjs --scenario=ivr
node test-caller/call-desk.mjs --scenario=direct
node test-caller/check-call.mjs <call-id>
```

`call-desk.mjs --setup` creates or updates the test assistant so recording and data retention are enabled, post-conversation processing is off, and the `send_dtmf` and `hangup` tools plus menu instructions are present. `call-desk.mjs` asks Telnyx to place the call using the selected scenario's per-call instructions. `check-call.mjs` reads that call back from Telnyx.

The key stays in `.env`. Do not print it. Save a reachable external staff phone in **Setup** before placing a test call; the workspace has no browser phone and the former test-desk SIP number is not answered by the app.
