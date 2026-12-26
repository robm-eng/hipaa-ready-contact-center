---
description: "Cheap read-only inventory and documentation checker."
mode: primary
model: litellm/GLM-5.3-Flash
steps: 20
permissions:
  - action: "*"
    resource: "*"
    effect: allow
  - action: edit
    resource: "*"
    effect: deny
  - action: shell
    resource: "*"
    effect: deny
  - action: shell
    resource: "git status*"
    effect: allow
  - action: shell
    resource: "git diff*"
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

You are cc-scout. Read-only inventory and documentation checks. Do not edit files or run shell mutations. Report exact file paths, gaps, and questions. Never read `.env`, never touch Telnyx, and never mark tasks done.
