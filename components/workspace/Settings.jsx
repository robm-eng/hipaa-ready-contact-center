import { Fragment, useEffect, useRef, useState } from "react";
import { request } from "./useDesk";
import { Box, State, TableHead } from "./Kit";
import { canUseButton } from "../../lib/access.mjs";
import PeoplePanel from "../access/PeoplePanel";
import RolesPanel from "../access/RolesPanel";
import ActivityLog from "../access/ActivityLog";
import LineLimitsForm from "../lines/LineLimitsForm";
import PhoneMenu from "../menu/PhoneMenu";
import { RecordingSettings } from "./Recording";
import LineStaffForm from "../lines/LineStaffForm";
import { SETUP_SECTIONS, setupSectionsFor } from "./setup-sections.mjs";
import { useScrollFade } from "./scroll-fade.mjs";

const DEFAULT_MAX_WAIT_SECONDS = 600;

// Setup section links. On a narrow screen the list scrolls sideways, so keep
// the current section in view and fade the edge with more items.
function SetupSections({ sections, active }) {
  const navRef = useRef(null);
  const key = sections.join("|");
  useScrollFade(navRef, active + "|" + key);
  return (
    <nav ref={navRef} className="sidelist setup-sections" aria-label="Setup sections">
      {SETUP_SECTIONS.filter((item) => sections.includes(item.id)).map(
        (item) => (
          <a
            key={item.id}
            href={"#setup/" + item.id}
            aria-current={item.id === active ? "page" : undefined}
          >
            {item.label}
          </a>
        ),
      )}
    </nav>
  );
}

function Check({ title, info, ok, yes = "Configured", no = "Check" }) {
  return (
    <div className="check-row">
      <strong>{title}</strong>
      <State tone={ok ? "live" : "held"}>{ok ? yes : no}</State>
      <p>{info}</p>
    </div>
  );
}

export function PhoneSystemStatus({ phoneSystem, onCheckAgain }) {
  const unknown = phoneSystem.status === "unknown";
  const wrong = ["not_working", "partly_working"].includes(phoneSystem.status);
  const contact =
    phoneSystem.contact || "the person who installed this system";
  return (
    <div className="between">
      <p
        className={
          "phone-system-line " +
          phoneSystem.status +
          (unknown ? " quiet" : "")
        }
        role="status"
      >
        {phoneSystem.message}
        {wrong ? ". Tell " + contact + "." : ""}
      </p>
      {unknown ? (
        <button type="button" onClick={onCheckAgain}>
          Check again
        </button>
      ) : null}
    </div>
  );
}

function clockText(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || "").trim());
  if (!match) return String(value || "");
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isFinite(hour) || hour > 23 || minute > 59) return String(value || "");
  const suffix = hour < 12 ? "AM" : "PM";
  const shown = hour % 12 === 0 ? 12 : hour % 12;
  return `${shown}${minute ? ":" + String(minute).padStart(2, "0") : ""} ${suffix}`;
}

function lineHoursText(q) {
  const hours = q.business_hours;
  const days = Array.isArray(hours?.days) ? hours.days.map(Number) : [];
  const everyDay = [0, 1, 2, 3, 4, 5, 6].every((day) => days.includes(day));
  const open = clockText(hours?.open || "08:00");
  const close = clockText(hours?.close || "18:00");
  return `${everyDay ? "Every day" : "Mon-Fri"} ${open}–${close}`;
}

function lineWaitText(q) {
  const raw = Number(q.max_wait_seconds ?? DEFAULT_MAX_WAIT_SECONDS);
  const seconds = Number.isFinite(raw) ? raw : DEFAULT_MAX_WAIT_SECONDS;
  const minutes = seconds / 60;
  const shown = Number.isInteger(minutes)
    ? minutes
    : Math.round(minutes * 10) / 10;
  return `${shown} min`;
}

function lineMostText(q) {
  return q.max_waiting == null ? "No limit" : String(q.max_waiting);
}

function LinesSetup({
  lines,
  state,
  canManageLines,
  allowed,
  onEvent,
  membersFor,
  children,
}) {
  const [openLineId, setOpenLineId] = useState("");
  return (
    <div className="lines-setup">
      <div className="between section-head">
        <h2>Lines</h2>
      </div>
      {lines.length === 0 ? (
        <p className="quiet">No lines yet.</p>
      ) : (
        <table className="lines-table">
          <TableHead
            columns={[
              "Line",
              "Staff",
              "Open hours",
              { label: "Longest wait", className: "num" },
              { label: "Most waiting", className: "num" },
            ]}
          />
          <tbody>
            {lines.map((q) => {
              const isOpen = canManageLines && openLineId === q.id;
              const formId = "line-form-" + q.id;
              const members = membersFor(q);
              return (
                <Fragment key={q.id}>
                  <tr>
                    <td data-label="Line">
                      {canManageLines ? (
                        <button
                          type="button"
                          className="rowlink"
                          aria-expanded={isOpen}
                          aria-controls={formId}
                          onClick={() => setOpenLineId(isOpen ? "" : q.id)}
                        >
                          {q.name}
                        </button>
                      ) : (
                        q.name
                      )}
                    </td>
                    <td data-label="Staff">
                      {members.length === 0 ? (
                        "No assigned staff"
                      ) : (
                        <div className="line-staff-cell">
                          <span className="line-staff-count">
                            {members.length} {members.length === 1 ? "person" : "people"}
                          </span>
                          <span
                            className="line-staff-names"
                            title={members.join(", ")}
                          >
                            {members.join(", ")}
                          </span>
                        </div>
                      )}
                    </td>
                    <td data-label="Open hours">{lineHoursText(q)}</td>
                    <td data-label="Longest wait" className="num">
                      {lineWaitText(q)}
                    </td>
                    <td data-label="Most waiting" className="num">
                      {lineMostText(q)}
                    </td>
                  </tr>
                  {isOpen ? (
                    <tr className="line-form-row">
                      <td colSpan={5}>
                        <div id={formId}>
                          <LineLimitsForm
                            state={state}
                            lineId={q.id}
                            onEvent={onEvent}
                            allowed={allowed}
                          />
                        </div>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
      {children}
    </div>
  );
}

export default function Settings({
  d,
  privacy,
  dirtyRef,
  access,
  section = "",
  privacyInfo: givenPrivacyInfo,
}) {
  const { s, state, agent, post, live, disabled, call, wrap } = d;
  const allowed = (button) => !access || canUseButton(access?.permissions, button);
  const canManageSettings = allowed("setupSave");
  const canManageLines = allowed("linesManage") && state.busyLinesEnabled !== false;
  const lines = state.lines?.length ? state.lines : s.queues;
  const membersFor = (q) =>
    (d.staff || [])
      .filter((a) => (a.skills || []).some((k) => k.skill === q.skill))
      .map((a) => a.display_name);
  const canManagePeople =
    !privacy && Boolean(access?.person) && allowed("peopleManage");
  const peopleSection = canManagePeople ? (
    <PeoplePanel onSignedOut={(data) => access.onSignedOut?.(data)} />
  ) : null;
  const phoneMenu = !privacy ? <PhoneMenu access={access} dirtyRef={dirtyRef} /> : null;
  const canManageRoles =
    !privacy && Boolean(access?.person) && allowed("rolesManage");
  const rolesSection = canManageRoles ? (
    <RolesPanel onSignedOut={(data) => access.onSignedOut?.(data)} />
  ) : null;
  const canEditLineStaff =
    !privacy &&
    Boolean(access?.person) &&
    allowed("linesManage") &&
    !allowed("peopleManage");
  const lineStaffSection = canEditLineStaff ? (
    <LineStaffForm onSignedOut={access.onSignedOut} />
  ) : null;
  const canReadActivity =
    !privacy && Boolean(access?.person) && allowed("auditRead");
  const activitySection = canReadActivity ? (
    <ActivityLog onSignedOut={access.onSignedOut} />
  ) : null;
  const linesSection =
    !privacy && (canManageLines || canEditLineStaff) ? (
      <LinesSetup
        lines={lines}
        state={state}
        canManageLines={canManageLines}
        allowed={allowed}
        onEvent={d.onEvent}
        membersFor={membersFor}
      >
        {lineStaffSection}
      </LinesSetup>
    ) : null;
  const [config, load] = useState(null),
    [version, retry] = useState(0),
    [err, fail] = useState(false),
    [edits, edit] = useState({}),
    [message, notify] = useState(""),
    [privacyInfo, setPrivacyInfo] = useState(givenPrivacyInfo ?? null);
  useEffect(() => {
    if (!privacy) return;
    let current = true;
    request("/api/privacy")
      .then((x) => {
        if (current) setPrivacyInfo(x);
      })
      .catch(() => {
        if (current) setPrivacyInfo(null);
      });
    return () => {
      current = false;
    };
  }, [privacy]);
  useEffect(() => {
    if (privacy || !canManageSettings) return;
    let current = true;
    load(null);
    fail(false);
    request("/api/telnyx/setup")
      .then((x) => {
        if (current) load(x);
      })
      .catch(() => {
        if (current) fail(true);
      });
    return () => {
      current = false;
    };
  }, [version, privacy, live, canManageSettings]);
  const dirty = Object.keys(edits).length > 0;
  useEffect(() => {
    if (!dirty) return;
    const warn = (e) => {
      e.preventDefault();
      e.returnValue = true;
    };
    dirtyRef.current = true;
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
      dirtyRef.current = false;
    };
  }, [dirty, dirtyRef]);
  if (privacy) {
    const rec = privacyInfo?.recordingSummary || {};
    const known = rec.known === true;
    const recorded = known && Boolean(rec.recordCalls);
    const written = recorded && Boolean(rec.transcriptsEnabled);
    const canRecord = rec.canRecord !== false;
    const retention = Number(rec.retentionDays);
    const support =
      privacyInfo?.supportContact || "the person who installed this system";
    return (
      <>
        <div className="halves">
          <Box title="Calls">
            <div className="item">
              <strong>Recording</strong>
              {!known ? (
                <p>
                  {"Can't check the recording settings right now. Calls may be recorded."}
                </p>
              ) : (
                <>
                  <p>
                    {recorded
                      ? written
                        ? "Calls are recorded and written out."
                        : "Calls are recorded, but not written out."
                      : "Calls are not recorded or written out."}
                  </p>
                  {recorded && Number.isFinite(retention) && retention > 0 ? (
                    <p>
                      Recordings are kept for {retention} days, then deleted.
                    </p>
                  ) : null}
                  {recorded && rec.noticeEnabled ? (
                    <p>
                      Callers hear a notice before they are connected to staff.
                    </p>
                  ) : null}
                  {!recorded && !canRecord ? (
                    <p>
                      Recording isn't set up on this system yet. Tell {support}.
                    </p>
                  ) : null}
                </>
              )}
            </div>
          </Box>
          <Box title="Notes">
            <div className="item">
              <strong>Saved while you type</strong>
              <p>
                Notes are saved while you type. A refresh keeps them. Finish
                wrap-up to save the outcome and notes to the call record.
              </p>
            </div>
            <div className="item">
              <strong>Leave sensitive details out</strong>
              <p>
                Keep notes short and about the call. Leave sensitive details
                out of notes.
              </p>
            </div>
          </Box>
        </div>
        <Box title="Use made-up data only">
          <p role="alert">
            <strong>Use made-up data only.</strong> Until the organization
            confirms its agreements for this system, do not enter real names,
            real phone numbers, or health details.
          </p>
        </Box>
      </>
    );
  }
  const sections = setupSectionsFor(access, {
    privacy,
    busyLines: state.busyLinesEnabled !== false,
  });
  const active = sections.includes(section) ? section : sections[0] || "";
  function frame(panel) {
    if (!sections.length)
      return <p role="status">No setup changes are available for your role.</p>;
    return (
      <div className="sided setup">
        <SetupSections sections={sections} active={active} />
        <div className="setup-body">{panel}</div>
      </div>
    );
  }
  if (!canManageSettings) {
    return frame(
      active === "people"
        ? peopleSection
        : active === "roles"
          ? rolesSection
          : active === "lines"
            ? linesSection
            : active === "phone-menu"
              ? phoneMenu
              : active === "activity"
                ? activitySection
                : null,
    );
  }
  if (!config) {
    if (active === "general" || active === "call-recording") {
      const title =
        active === "call-recording" ? "Call recording" : "Phone system";
      return frame(
        <Box title={title}>
          {err ? (
            <>
              <p role="alert">Unable to load configuration.</p>
              <button onClick={() => retry(version + 1)}>Retry setup</button>
            </>
          ) : (
            <p role="status">Loading configuration…</p>
          )}
        </Box>,
      );
    }
    return frame(
      active === "people"
        ? peopleSection
        : active === "roles"
          ? rolesSection
          : active === "lines"
            ? linesSection
            : active === "phone-menu"
              ? phoneMenu
              : active === "activity"
                ? activitySection
                : null,
    );
  }
  const value = {
    ...s.settings,
    ...edits,
  };
  const num = config.phoneNumbers.find(
    (n) => n.phone_number === value.fromNumber,
  );
  const appIds = new Set(config.callControlApplications.map((a) => a.id));
  const phoneSystem = config.phoneSystem || {
    status: "not_working",
    message: "Not working: calls can't come in or go out",
    contact: "the person who installed this system",
  };
  const phoneSystemUnknown = phoneSystem.status === "unknown";
  const numberBroken =
    config.listsChecked !== false &&
    !phoneSystemUnknown &&
    Boolean(value.fromNumber) &&
    (!num ||
      !num.connection_id ||
      !appIds.has(num.connection_id) ||
      num.connection_id !== value.connectionId);
  const change = (patch) => {
    edit({ ...edits, ...patch });
    notify("");
  };
  const generalPanel = (
    <>
      <Box title="Phone system">
        <PhoneSystemStatus
          phoneSystem={phoneSystem}
          onCheckAgain={() => retry(version + 1)}
        />
      </Box>
      <Box title="Number customers see">
        <form
          id="phone-settings-form"
          className="field-rows"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!dirty || numberBroken || disabled || call || wrap) return;
            const body = { ...edits, agentId: agent?.id };
            if (num?.connection_id) body.connectionId = num.connection_id;
            if (
              await post("telnyx/setup", body, "Saving setup")
            ) {
              edit({});
              notify("Settings saved.");
              retry(version + 1);
            }
          }}
        >
          <label>
            <span>Number customers see</span>
            <select
              value={value.fromNumber || ""}
              disabled={!config.phoneNumbers.length}
              onChange={(e) => {
                const n = config.phoneNumbers.find(
                  (x) => x.phone_number === e.target.value,
                );
                change({
                  fromNumber: e.target.value,
                  connectionId: n?.connection_id || value.connectionId,
                });
              }}
            >
              <option value="" disabled>
                Select number
              </option>
              {config.phoneNumbers.map((n) => (
                <option key={n.id ?? n.phone_number}>{n.phone_number}</option>
              ))}
            </select>
          </label>
          {numberBroken && (
            <p className="problem" role="alert">
              This number can't work. It isn't connected to the phone system yet.
            </p>
          )}
          {dirty && (
            <div className="unsaved">
              Unsaved changes:{" "}
              {value.autoRing ? "ring free staff automatically" : "manual pickup"}
              {numberBroken ? ". Fix the number customers see." : ""}
            </div>
          )}
          {(call || wrap) && (
            <p>Finish your current interaction before saving changes.</p>
          )}
          <div className="line">
            {allowed("setupSave") && (
              <button
                className="primary"
                disabled={
                  !dirty || numberBroken || disabled || !!call || !!wrap
                }
              >
                Save changes
              </button>
            )}
            <button
              type="button"
              disabled={!dirty || disabled}
              onClick={() => edit({})}
            >
              Discard
            </button>
          </div>
        </form>
        <div role="status">{message}</div>
      </Box>
      <div className="field-rows setup-auto-ring">
        <label className="check">
          <input
            type="checkbox"
            form="phone-settings-form"
            checked={!!value.autoRing}
            onChange={(e) => change({ autoRing: e.target.checked })}
          />
          <span>Ring free staff automatically</span>
        </label>
      </div>
    </>
  );
  const panels = {
    general: generalPanel,
    people: peopleSection,
    roles: rolesSection,
    lines: linesSection,
    "phone-menu": phoneMenu,
    "call-recording": (
      <RecordingSettings d={d} contact={phoneSystem.contact} />
    ),
    activity: activitySection,
  };
  return frame(panels[active] ?? null);
}
