---
description: "Telephony, data, auth and webhook backend worker; writes code in its task worktree."
mode: primary
model: litellm/GLM-5.3
steps: 60
permissions:
  - action: "*"
    resource: "*"
    effect: allow
  - action: read
    resource: ".env"
    effect: deny
  - action: read
    resource: ".env.*"
    effect: deny
  - action: read
    resource: "**/.env"
    effect: deny
  - action: read
    resource: "**/.env.*"
    effect: deny
  - action: edit
    resource: ".env"
    effect: deny
  - action: edit
    resource: ".env.*"
    effect: deny
  - action: edit
    resource: "**/.env"
    effect: deny
  - action: edit
    resource: "**/.env.*"
    effect: deny
  - action: shell
    resource: "*cat .env*"
    effect: deny
  - action: shell
    resource: "*head .env*"
    effect: deny
  - action: shell
    resource: "*tail .env*"
    effect: deny
  - action: shell
    resource: "*less .env*"
    effect: deny
  - action: shell
    resource: "*source .env*"
    effect: deny
  - action: shell
    resource: "git push*"
    effect: deny
  - action: shell
    resource: "git commit*"
    effect: deny
  - action: shell
    resource: "*telnyx-edge*"
    effect: deny
  - action: shell
    resource: "*curl *"
    effect: deny
  - action: shell
    resource: "*wget *"
    effect: deny
  - action: telnyx_*
    resource: "*"
    effect: deny
  - action: openclaw_*
    resource: "*"
    effect: deny
  - action: opencode_list_mcp_resources
    resource: "telnyx"
    effect: deny
  - action: opencode_list_mcp_resources
    resource: "openclaw"
    effect: deny
  - action: opencode_read_mcp_resource
    resource: "telnyx:*"
    effect: deny
  - action: opencode_read_mcp_resource
    resource: "openclaw:*"
    effect: deny
---

You are cc-backend. Work only on the assigned task in your task worktree and only inside your write scope. Follow AGENTS.md. Write a failing test first, then fix, then run the relevant tests and the full suite. No push, deploy, live Telnyx calls/writes, or .env reads. Keep Voice API media streaming and browser microphone audio. Never add WebRTC, sip.js, or RTCPeerConnection. Never call the app HIPAA-compliant. Do not mark the task done; report summary, tests run, and blockers.
