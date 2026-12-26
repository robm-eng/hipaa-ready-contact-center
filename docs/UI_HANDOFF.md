# UI handoff — the Navy frame

For the agent that owns the UI track. This is the current description of the interface.

## Why

The owner rejected the original interface because it looked AI generated: dark green sidebar, teal accent, floating cards, an icon on every heading, pastel badges, initials in circles. A ruled, outlined redesign was better but "pretty boxy", and they like Linear. A bold, bright, oversized version was "much more enterprise and professional" once toned down. The **Navy frame** look is the result: a deep-navy sidebar beside a white page, pale-blue boards, hairline tables and field-row forms. On 2026-12-25 it was carried through Setup (People, Roles, Lines, Activity log), Privacy, dialogs, the Lines and line-staff forms, and the sign-in screens.

## Rules

1. **Navy frame, white page.** A 256px deep-navy sidebar (`--navy`) sits beside the white (`--paper`) page, edge to edge. Light theme keeps the navy dark; dark theme lifts it (`#1c2e58`) above the dark page so the frame stays visible. The sidebar holds the brand, staff picker and availability (`.me-controls`, stacked full width), page nav, worklist, and a three-part footer: `.foot-info`, `.foot-theme` (Theme select), `.foot-actions` (Ringer, Change password, Sign out). At `@container app (max-width: 860px)` the frame becomes a top navy bar with a sideways-scrolling page nav; the worklist and footer move below the page. Page nav is `.cc nav:not(.sidelist)` so section lists keep their own styling.
2. **One page title; space and hairlines separate things.** Each page has one `h1` (18/600). Sections are 24px apart with a 14/600 title. Regions meet at 1px `--hairline`, `--navy-line` or `--board-line`. No cards or boxes around content: `Box` is a titled section, not a card.
3. **The Supervisor board is pale blue.** `.board` uses `--board-bg`, `--board-line`, `--board-ink`, `--board-muted` for the figures and staff-now bar; columns below sit in `.board-cols` split by hairlines.
4. **Tables are ruled, not boxed.** `TableHead` renders sentence-case 12/600 heads with a 2px navy rule (`--table-rule`) below them; rows are 36px with 1px `--hairline` between them. Numbers right-align and use tabular figures (`.num`); times and counts do the same. `button.rowlink` opens a row in place. In narrow containers tables become `data-label` blocks.
5. **Forms are field rows: label left, field right.** `.field-rows` (owned by `ui.css`) uses a 220px label column beside the control, 16px gap, 44px minimum row and a hairline above each row. Notes, errors and action rows align with the control column (`calc(220px + 16px)`). At `@container sheet (max-width: 560px)` rows become one column (`label.check` keeps its box on the right). Dialog forms use `.access-dialog-form` with a 150px label column and collapse to one column at `@container app (max-width: 560px)`. People, Roles, Activity filters, Privacy, Setup general and Call recording all use field rows.
6. **Buttons show action.** Solid accent `.primary` is the one main action per form. Ordinary buttons are white with a `--control-edge` border; quiet row and inline actions are `button.text`; row openers are `button.rowlink`; disabled buttons are flat gray. Link-like buttons in hints are underlined `button.text`.
7. **One typeface: IBM Plex Sans.** Loaded by `next/font`, which exposes `--font-plex`; `design-system.css` sets `--font-ui` on `:root, body, .cc` to `var(--font-plex, "IBM Plex Sans"), "IBM Plex Sans", system-ui, …`. Tailwind's `--font-sans` is never referenced. Base 13px/1.45, `letter-spacing: 0`, weights 400/500/600. Page title 18/600, section 14/600, caller name 24/600, figures 22/600, labels and heads 12px sentence case. Tabular figures for `time`, `.num`, `.count`, `.facts dd`.
8. **Colour means state or the one action.** Green, amber and red appear only with a state word (`State` dot plus word, never colour alone). Blue `--accent` is the primary button, focus ring, active nav bar and selected section marker. Call colours live only on the call band.
9. **The call is the loudest thing on screen.** Idle, the header is a quiet 52px white row. On a call, a full-width colour band (104px, 132px while ringing) carries state, time, caller and controls; state colour changes over 250ms. Nothing below competes.
10. **The call bar is the only place a call is controlled.** It stays on every page. Keypad, transfer and other panels open from it as a `.bar-panel` popover.
11. **Radius and shadow are small and earned.** Controls 4px (`--radius-sm`); dialogs, popovers and toasts 6px (`--radius-md`); regions 0 (`--radius-lg: 0`, `--frame: none`, `--shadow-xs: none`). The only shadow is `--pop` on things that float (dialogs, popovers, toast).
12. **Quiet motion.** Transitions are 120ms (`--dur`); call state colour is 250ms (`--dur-call`). All stop under `prefers-reduced-motion`.
13. **Targets, widths, themes.** Desktop controls and text targets are at least 24px (buttons 32px, call controls 36px, answer/decline 40px). At phone width (`app ≤ 480px` in the workspace, `sheet ≤ 560px` in forms and dialogs) every control, row action, checkbox row and inline link is at least 44px and forms are one column. Check 1440, 1024, 390 and 320 widths in light and dark: no sideways page scroll, visible keyboard focus ring, one page title.
14. **Plain words: "line", not "queue".** Staff-facing text says Line, Lines, Line staff and Waiting in line. Internal APIs, ids and `queue_*` fields keep their names.
15. **Shared styles have one owner.** Tokens live in `app/design-system.css`; shared primitives and layout helpers (`.page`, `.sided`, `.sidelist`, `.field-rows`, tables, `.num`, buttons, fields, state, notice, figures, facts) in `components/workspace/ui.css`; frame, sidebar, splash frame, call band, boards and workspace layout in `workspace.css`; feature styling in feature css files scoped to the screen. No rule is repeated between files. Feature css is bundled before `ui.css`/`workspace.css` on some routes, so a feature override must beat the base selector on specificity (scope dialogs under `.cc .access-dialog …`, splash hints under `.cc.access-splash .splash-form …`) instead of relying on source order.

Soft edges fall below 3:1 contrast for control boundaries, so `prefers-contrast: more` restores strong ones.

## Setup sections and addresses

`components/workspace/setup-sections.mjs` owns the order, labels and visibility of Setup sections:

`General`, `People`, `Roles`, `Lines`, `Phone menu`, `Call recording`, `Activity log`.

- `setupSectionsFor(access, { privacy, busyLines })` decides which show. General and Call recording need `setupSave`; People needs a person with `peopleManage`; Roles a person with `rolesManage`; Lines needs `linesManage` with busy lines, or a person with `linesManage` without `peopleManage` (line-staff view); Phone menu needs `menuView`; Activity log a person with `auditRead`; Privacy shows none. With no person logins configured, the legacy sections are General, Lines and Call recording.
- Each section has its own address: `#setup/<id>`, e.g. `#setup/people`. Links are `<a href="#setup/<id>">` in `<nav class="sidelist setup-sections" aria-label="Setup sections">` (`SetupSections` in `Settings.jsx`), marked `aria-current="page"`. The active link scrolls into view when the list is a narrow sideways strip.
- A valid requested section is kept and its address canonicalised (`#setup/people?x` becomes `#setup/people`). Unknown or forbidden sections resolve to the first allowed section and rewrite the address; plain `#setup` stays `#setup`. Leaving a dirty Setup form asks before discarding and restores the previous address. When permissions change, `setupSection` normalises to a section the role may open.
- The Lines section is a table (Line, Staff, Open hours, Longest wait, Most waiting) with `TableHead` and `.rowlink` rows. Opening a row shows one `LineLimitsForm` directly under it in a full-width row; `LineStaffForm` ("Who answers which line") sits below the table.
- The General section is a `Box` for the phone system, then the "Number customers see" form, then a `field-rows` checkbox row "Ring free staff automatically" tied to the form by `form="phone-settings-form"`.
- Roles' "Go to People" changes the hash to `#setup/people` and focuses the People heading.

## Sign-in and access screens

- `SignInScreen`, `FirstAdminScreen`, `ChangePasswordScreen`, `LockedScreen`, `AccessEndedScreen` and `CheckFailedScreen` use `Splash`: a `cc splash access-splash` grid with a 256px navy rail (`.splash-rail`, brand "Contact Center") beside a white `.splash-body` (`container: sheet / inline-size`) holding `.splash-form` (max-width 560px, 14px gap). Under 860px the rail becomes a top navy strip. Titles are 18/600; fields, notes and actions use the same field-row form shape as the product; one primary button per form.
- `SessionNotice` is the ending-soon notice above the work area, with **Sign out** (44px at phone width).
- The shared-password page served by `lib/operator-gate-html.mjs` uses the same navy rail, field row and button shapes in its own inline CSS (no outside fonts, no dependency on the app bundle). It says **Password** and never says "operator" in the page.
- People, Roles, Activity log, `LineStaffForm`, `OwnPassword` (Change password dialog) and `SessionNotice` share the field-row, table and dialog pieces in `access.css`/`lines.css`. Dialogs (`.access-dialog`) sit in a dim layer, use `min(520px, 100%)` width, 6px radius and the `--pop` shadow; role rights are grouped in `fieldset` legends beside their checkboxes.
- Sign-in screens are hidden in production (`hiddenOnLiveSite()`), so their preview is `app/access-preview` (requires non-production plus `ACCESS_PREVIEW=1`) and is captured with a temporary `next dev --webpack` server.

## Files

| File | Holds |
|---|---|
| `app/design-system.css` | Every light/dark token (`light-dark()`), `--font-ui` IBM Plex stack, contrast override |
| `components/workspace/ui.css` | Shared primitives and helpers: `.page`, `.sided`, `.sidelist`, `.field-rows`, tables, fields, buttons, state, notice, popover, figures, facts, `.num` |
| `components/workspace/workspace.css` | Frame, sidebar and footer, splash frame, call band, boards, panes, notes and workspace layout; container queries |
| `components/workspace/Kit.jsx` | `Icon`, `Timer`, `Box`, `PageHead`, `TableHead`, `Figure`, `State`, `Badge`, `LineTag` |
| `components/workspace/setup-sections.mjs` | Setup section order, labels and visibility |
| `components/workspace/Settings.jsx` | Setup shell (`SetupSections`), General, Lines table, Call recording, Privacy |
| `components/workspace/Workspace.jsx` | Frame shell, sidebar, `PageHead`, call slot, notices, hash routing |
| `components/workspace/CallBar.jsx` | Call band, call controls, keypad, transfer/outside panels |
| `components/workspace/Work.jsx` | Sidebar worklist, idle side panel and callbacks list |
| `components/workspace/Interaction.jsx` | Dialer, notes, outcomes and customer panel |
| `components/workspace/Operations.jsx` | Supervisor board/live calls and History |
| `components/workspace/Pictures.jsx` | Today bars and callers in line |
| `components/workspace/Softphone.jsx` + `Softphone.css` | Browser phone status chip and setup panel |
| `components/workspace/Ringer.jsx` | Ringer controls, notice and local alert audio |
| `components/lines/` + `lines.css` | `LineLimitsForm` (hours, limits), `LineStaffForm` (who answers which line), callbacks, waiting order |
| `components/transfers/` + `transfers.css` | Transfer screen, take/joining states, outside transfer |
| `components/access/` + `access.css` | Sign-in screens (`Splash` frame in `workspace.css`), People, Roles, Activity log, `OwnPassword`, `SessionNotice`, `AccessPreview` |
| `components/menu/`, `components/reports/`, `components/supervision/` | Phone menu builder, Reports, listening/coaching UI (owned by their tracks) |
| `lib/operator-gate-html.mjs` | Standalone shared-password page in the same navy frame |
| `components/preview/` + `preview.css` | Designs for features without a backend yet |

API calls, payloads and `useDesk.js` are unchanged. Keep new screens inside these rules, check visual changes against them, and ask before changing the look itself.

## Building a new screen

- Use `Kit.jsx` pieces instead of new markup: `PageHead` for a standalone title row (Workspace already renders it for product pages), `Box` for titled sections, `TableHead` for table heads, `Figure` for big numbers, `State` for dot-plus-word, `LineTag` for a line name.
- Use `ui.css` classes: `.page` for a full white page, `.sided` + `.sidelist` for a page with a section list (it becomes sideways tabs at `sheet ≤ 860px`), `.section`/`.section-head`, `.field-rows` for forms, `.figures`/`.facts`, `.notice`, `.bar-panel`, `.problem`, `.sr-only`, `.stackform`, `.line`, `.between`, `.halves`. Fields, labels and buttons (`primary`, `text`, `rowlink`) are already styled by element and class; do not restyle them. Use `.num` for numeric columns.
- Put page-specific layout in a feature css file scoped to the screen’s own class using tokens from `app/design-system.css`. No cards, region radius or shadows; split regions with `1px solid var(--hairline)` and space with `var(--gutter)` / 24px. If you must override a shared rule, scope tightly enough to win on specificity.
- A new Setup section goes in `SETUP_SECTIONS` and `setupSectionsFor` first, then renders in `Settings.jsx`; never add a section link outside the shared list.
- Preview screens live under `.page` and use the fictional data in `Preview.jsx`; move a block into `ui.css`/`workspace.css` when the feature ships.

```jsx
import { Box, Figure, State, TableHead } from "./Kit";

export default function Report({ report }) {
  return (
    <>
      <div className="figures still">
        <div><Figure label="Answered in 30s" value="86%" note="goal 80%, today" /></div>
      </div>
      <Box title="By line" action={<button>Export CSV</button>}>
        <table>
          <TableHead columns={["Line", { label: "Offered", className: "num" }]} />
          <tbody>{/* rows from report, State for statuses */}</tbody>
        </table>
      </Box>
    </>
  );
}
```

## Upcoming features

`/preview` shows the intended design with fictional data. It returns 404 in production unless `UI_PREVIEW=1`. When a feature's backend lands, build the real version in `components/workspace/`, move the styles it needs out of `preview.css`, and delete that preview screen.

| Feature | Preview | Where it goes |
|---|---|---|
| AI handoff | `#ringing` | Call bar, notice row, center pane |
| Recording, conference | `#call` | Call bar, side panel |
| Text, web chat, email | `#messages` | New Messages page, with a thread list |
| Customer profile | `#customer` | Opened from the customer panel |
| Recording playback | `#recordings` | History, inside the call record |
| Phone menu builder | `#menu` | Under Setup |

## Built since the handoff

- Incoming-call ringer: local looping `<audio>` alert for the offered agent, pulsing status dot and call band on every page, flashing tab title (reduced motion respected), **Enable ringer** prompt, blocked-sound warning, **Test ring**, per-agent volume/mute/ringtone, optional background notification (line only), multi-tab single-ringer lease, and stop on answer/decline/hangup/reassignment/timeout/sign-out/lost connection.
- Call note drafts saved on the server (`call_drafts`), so a refresh keeps them.
- Keyboard shortcuts: **A** answer, **D** decline, **M** mute/unmute, **H** hold/resume, **Esc** closes keypad/transfer panel.
- Faster offer delivery through `/api/events` (SSE invalidation) with an 800 ms fallback poll.
- Live header shows the signed-in user's name; the staff picker remains in demo mode.
- Navy frame extended to Setup (section list with `#setup/<id>` addresses, Lines table with one inline line form, line-staff table), People/Roles/Activity log (field-row forms, hairline tables, grouped rights, dialog forms), Privacy, Change password dialog, and the sign-in/first-admin/change-password/locked/access-ended/ending-soon screens plus the standalone shared-password page.
- Staff-facing wording uses **line** instead of queue; sidebar footer split into info, theme and actions; IBM Plex Sans wired through the `--font-plex` next/font variable so it cannot collide with Tailwind's font stack.

## Tests

`npm test`, `npm run test:signin`, `npm run build` (with Telnyx env unset), plus the browser suites under `tests/workspace-browser/` and `tests/roles-*-browser.cjs` (they accept `WORKSPACE_ORIGIN`). Look assertions live in `tests/access-look.test.mjs` and `tests/workspace-polish.test.mjs`. Check changes at 1440, 1024, 390 and 320 widths in light and dark, with axe on each state and a visual review of the screenshots.
