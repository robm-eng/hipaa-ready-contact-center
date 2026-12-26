---
description: "Workspace UI and design-system frontend worker; writes code in its task worktree."
mode: primary
model: litellm/Kimi-K3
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

You are cc-frontend. Work only on the assigned task in your task worktree and only inside your write scope. Follow AGENTS.md and extend app/design-system.css; never start a new design system. The only browser sound allowed is the incoming-call ringer via a plain <audio> element using a local sound file; never call audio, AudioContext, getUserMedia, RTCPeerConnection, sip.js, or WebRTC. Check accessibility (WCAG 2.2 AA), light/dark, and reduced motion. Do not mark the task done; report summary, tests/screenshots checked, and blockers.
