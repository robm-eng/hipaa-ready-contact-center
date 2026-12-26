import { useEffect, useState } from "react";
import { Customer, Dial, Interaction } from "./Interaction";
import { Box, TableHead } from "./Kit";
import { Day } from "./Pictures";
import {
  elapsed,
  queueName,
  valid,
  label,
  phoneFailedFor,
  waitingPreview,
  when,
  visibleText,
} from "./model.mjs";
import { formatStaffPhoneDisplay as fmtStaffPhone } from "../../lib/phone.mjs";
import { checkStaffPhoneKnown } from "../../lib/staff-phone.mjs";
import CallbacksList from "../lines/CallbacksList";
import { callbacksView } from "../lines/view.mjs";

function PracticeCall({ d }) {
  const [index, set] = useState(0);
  const contact = d.s.contacts[index];
  return (
    <Box title="Practice call" className="demo">
      <select
        aria-label="Practice caller"
        value={index}
        onChange={(e) => set(+e.target.value)}
      >
        {d.s.contacts.map((c, i) => (
          <option key={c.id} value={i}>
            {c.label}, {d.s.queues.find((q) => q.id === c.queue_id)?.name}
          </option>
        ))}
      </select>
      <button
        disabled={!contact || d.disabled}
        onClick={() =>
          d.post(
            "calls",
            {
              action: "simulate_inbound",
              queueId: contact.queue_id,
              callerLabel: contact.label,
              callerNumber: contact.number,
              reason: contact.reason,
            },
            "Starting practice call",
          )
        }
      >
        Start practice call
      </button>
    </Box>
  );
}

function WaitingRow({ d, c, stage, agent }) {
  const { s, reason, post, disabled, allowed } = d;
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  const since = Date.parse(c.created_at);
  const seconds = Number.isFinite(since)
    ? Math.max(0, Math.floor((Date.now() - since) / 1000))
    : 0;
  const level = seconds >= 120 ? "late" : seconds >= 60 ? "slow" : "fresh";
  const assigned = s.agents.find((a) => a.id === c.offered_agent_id);
  const match = agent?.skills.some((k) => k.skill === c.skill);
  const other = c.offered_agent_id && c.offered_agent_id !== agent?.id;
  const phoneFailed = phoneFailedFor(s, c, agent);
  const why = other
    ? "Offered to " + (assigned?.display_name || "another agent")
    : !match
      ? "Needs a different skill"
      : phoneFailed
        ? "Your phone did not answer"
        : "";
  const canPickUp = !disabled && !reason && !other && !phoneFailed &&
    c !== stage && match;
  return (
    <div className="item waiting-row" data-wait={level}>
      <div className="between">
        <strong>{visibleText(c.caller_label ?? "", { record: c, mode: "caller", empty: "Unknown" })}</strong>
        <time className={"wait-time " + level}>{elapsed(c.created_at)}</time>
      </div>
      <span className="quiet">{queueName(s, c)}</span>
      {why && <span className="quiet">{why}</span>}
      {phoneFailed && match && !other && (
        <small>
          Ask the person who installed this system to check your phone.
        </small>
      )}
      {canPickUp && allowed?.("callTake") !== false && (
        <div className="line">
          <button
            onClick={() =>
              post(
                "calls",
                { action: "answer", agentId: agent.id, callId: c.id },
                "Answering",
              )
            }
          >
            Pick up
          </button>
        </div>
      )}
      <span className="wait-track" aria-hidden="true">
        <span style={{ width: Math.min(100, (seconds / 180) * 100) + "%" }} />
      </span>
    </div>
  );
}

function Waiting({ d }) {
  const { waiting } = d;
  const { rows, more } = waitingPreview(waiting);
  return (
    <Box
      title="Waiting"
      action={<span className="count">{waiting.length}</span>}
    >
      {!waiting.length && <p>No callers waiting</p>}
      {rows.map((c) => (
        <WaitingRow
          key={c.id}
          d={d}
          c={c}
          stage={d.stage}
          agent={d.agent}
        />
      ))}
      {more > 0 && (
        <p className="quiet waiting-more">
          <a href="#operations">and {more} more</a>
        </p>
      )}
    </Box>
  );
}

function Shift({ d }) {
  const { s, agent, live, softphoneOn, phone, allowed } = d;
  const guard = checkStaffPhoneKnown(agent?.endpoint_value, {
    mode: live ? "live" : "demo",
    testNumbers: d.state.testRun?.numbers,
  });
  const spStatus = phone?.status || "idle";
  const spLabel =
    spStatus === "ready"
      ? "Ready for calls"
      : spStatus === "starting"
        ? "Starting phone"
        : spStatus === "connected"
        ? "On a call"
        : spStatus === "return"
        ? "Call still open"
        : spStatus === "connecting"
          ? "Connecting"
          : spStatus === "reconnecting"
            ? "Reconnecting"
            : spStatus === "other-tab"
              ? "Phone is open in another tab"
              : spStatus === "mic-blocked"
                ? "Microphone blocked"
                : spStatus === "no-mic"
                  ? "No microphone found"
                  : "Phone off";
  return (
    <>
      {softphoneOn ? (
        <Box title="My phone">
          <p className="reason">{spLabel}</p>
        </Box>
      ) : (
        <Box title="My phone">
          <p className="reason">
            {fmtStaffPhone(agent?.endpoint_value) ||
              (agent?.endpoint_value ? "Saved phone" : "No phone saved")}
          </p>
          <p className={guard.ok ? undefined : "problem"}>
            {!guard.ok
              ? "This phone number can't be used. Tell the person who installed this system."
              : !live
                ? "Practice mode, no real calls."
                : valid(agent?.endpoint_value, true)
                  ? "Saved. We have not checked that it rings."
                  : agent?.endpoint_value
                    ? "This phone number can't be used."
                    : "No phone saved yet."}
          </p>
        </Box>
      )}
      <Box
        title="Lines"
        action={
          allowed?.("navOperations") !== false ? (
            <a href="#operations">Supervisor</a>
          ) : null
        }
      >
        <table>
          <TableHead
            columns={[
              "Line",
              { label: "Waiting", className: "num" },
              { label: "Free", className: "num" },
            ]}
          />
          <tbody>
            {s.queuesView.map((q) => (
              <tr key={q.id}>
                <td>{q.name}</td>
                <td className={"num" + (q.waiting ? " hot" : "")}>
                  {q.waiting}
                </td>
                <td className="num">{q.available_agents}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Box>
      <Box title="Recent calls" action={<a href="#history">History</a>}>
        {!s.calls.length && d.finishedMainStatus === "loading" && (
          <p role="status">Loading calls…</p>
        )}
        {!s.calls.length && d.finishedMainStatus === "error" && (
          <div className="notice alert" role="alert">
            Recent calls could not be loaded.
            <button onClick={d.retryFinished}>Retry</button>
          </div>
        )}
        {!s.calls.length &&
          (!d.finishedMainStatus || d.finishedMainStatus === "ready") && (
            <p>No calls yet</p>
          )}
        <ol className="log">
          {s.calls.slice(0, 6).map((c) => (
            <li key={c.id}>
              <div className="between">
                <strong>{visibleText(c.caller_label ?? "", { record: c, mode: "caller", empty: "Unknown caller" })}</strong>
                <span className="quiet">{when(c.created_at)}</span>
              </div>
              <span className="quiet">{label(c)}</span>
            </li>
          ))}
        </ol>
      </Box>
    </>
  );
}

// Lives in the sidebar, so callers in line stay visible on every page.
export function Worklist({ d }) {
  return (
    <>
      <Waiting d={d} />
      {d.allowed?.("callbacksWork") !== false && (
        <CallbacksList
          view={callbacksView(d.state, { now: d.now })}
          agentId={d.agent?.id}
          onEvent={d.onEvent}
          disabled={d.disabled}
          allowed={d.allowed}
          live={d.live}
        />
      )}
      {!d.live &&
        d.state?.mode !== "live" &&
        d.allowed?.("demoCaller") !== false &&
        d.s.contacts.length > 0 && <PracticeCall d={d} />}
    </>
  );
}

export default function Work({ d, drafts, change, cancelDraft }) {
  const { stage } = d;
  return (
    <div className="panes">
      <div className="pane center">
        {stage ? (
          <Interaction
            key={stage.id}
            d={d}
            draft={drafts[stage.id] || {}}
            edit={(patch) => change(stage.id, patch)}
            clear={() => change(stage.id, null)}
            cancelDraft={() => cancelDraft(stage.id)}
          />
        ) : (
          <>
            <Dial d={d} />
            <Day d={d} />
          </>
        )}
      </div>
      <div className="pane aside">
        {stage ? <Customer d={d} /> : <Shift d={d} />}
      </div>
    </div>
  );
}
