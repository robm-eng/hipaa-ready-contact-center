# Release secrets (`golive/keys.mjs`)

Run this yourself in a terminal:

```bash
node golive/keys.mjs
```

It makes `CENTER_SECRET` and `CC_SESSION_SECRET` (48 random letters and
digits each) and stores them with `telnyx-edge secrets add NAME VALUE`. Only
the names are printed; values are never written to a file or log and are
scrubbed out of any error. If either name already exists in `secrets list`,
the script refuses and changes nothing. `node golive/keys.mjs --check` only
reads `secrets list` and says `present` or `missing` for each name.
`--dry-run` is for tests and uses `TELNYX_EDGE_BIN` as a fake command.

## What a new secret does to functions that already run

From `../telnyx-docs/public_llms_compute_functions-full.txt`:

- "Adding or changing a secret (`telnyx-edge secrets add`) does not affect an
  already-deployed function. Run `telnyx-edge ship` again to pick up the new
  secret." (section "Secrets require re-shipping")
- "Each secret is injected into all functions in your organization as an
  environment variable named after its key." Secrets are injected at deploy
  time; adding one does not restart or alter the running revision.

So neither name changes the live site until the next ship of a function.

## Does either name change today's live program (f3679c9)?

Checked at `git show f3679c9:lib/operator-gate.mjs` and the rest of that
commit:

- `CENTER_SECRET`: not read anywhere in `f3679c9`. No effect on today's live
  program, before or after a ship.
- `CC_SESSION_SECRET`: read by `userSessionSecret` (`lib/operator-gate.mjs`
  :81-87). When present it becomes the HMAC key for person/user session
  tokens (`u1.<sessionId>.<expires>.<sig>`) instead of a hash of
  `CC_OPERATOR_PASSWORD` (or the dev fallback). Adding it changes nothing
  now because secrets only reach the function at the next ship. On the next
  ship of the old program, existing `u1` user-session cookies signed with the
  old key stop verifying, so anyone signed in that way signs in once again;
  the shared operator-password cookie (`cc_operator_session`) is keyed by
  the password and is not affected. The new program requires this secret when
  `CC_PERSON_LOGIN=1` and exits/refuses at startup without it
  (`lib/startup.mjs`, `proxy.js`).

Practical order: run `keys.mjs` before the release ship, never mid-call; the
next ship of the site and relay/center picks both up. `keys.mjs` stores
values org-wide; it does not deploy anything.
