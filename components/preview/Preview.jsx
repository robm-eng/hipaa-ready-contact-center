"use client";
import { useEffect, useState } from "react";
import { Box, Icon, State } from "../workspace/Kit";
import "../workspace/ui.css";
import "../workspace/workspace.css";
import "./preview.css";

// Every value below is fictional and every control is local to this page.

function Bar({ tone, status, time, name, info, big, hint, children }) {
  return (
    <section
      className={"callbar " + tone + (big ? " hero" : "")}
      aria-label="Call"
    >
      <div className="bar-row">
        <div className="bar-state">
          <span>{status}</span>
          <time>{time}</time>
        </div>
        {name && (
          <div className="bar-who">
            <strong>{name}</strong>
            <span>{info}</span>
          </div>
        )}
        {hint && <span className="bar-hint">{hint}</span>}
        <div className="bar-actions">{children}</div>
      </div>
      {big && (
        <div className="bar-big">
          <h2>{big.name}</h2>
          <dl>
            {big.info.map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </section>
  );
}
const jordan = {
  name: "Jordan Alvarez",
  info: [
    ["Phone", "+1 (415) 555-0181"],
    ["Queue", "General Support"],
    ["Direction", "Inbound"],
    ["Previous calls", 4],
  ],
};
function Facts({ rows }) {
  return (
    <dl className="facts">
      {rows.map(([k, v]) => [<dt key={k}>{k}</dt>, <dd key={k + "v"}>{v}</dd>])}
    </dl>
  );
}
function Table({ head, rows, num = [] }) {
  const cls = (i) => (num.includes(i) ? "num" : undefined);
  return (
    <table>
      <thead>
        <tr>
          {head.map((h, i) => (
            <th scope="col" key={i} className={cls(i)}>
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r, n) => (
          <tr key={n}>
            {r.map((c, i) => (
              <td key={i} className={cls(i)}>
                {c}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
function Log({ items }) {
  return (
    <ol className="log">
      {items.map(([title, at, text]) => (
        <li key={title + at}>
          <div className="between">
            <strong>{title}</strong>
            <span className="quiet">{at}</span>
          </div>
          <span className="quiet">{text}</span>
        </li>
      ))}
    </ol>
  );
}

function Ringing() {
  return (
    <>
      <Bar
        tone="ringing"
        big={jordan}
        status="Incoming call"
        time="00:06"
      >
        <button className="answer">
          <Icon name="phone" />
          Answer
        </button>
        <button>Decline</button>
        <button>Silence</button>
      </Bar>
      <div className="notice">
        Your browser is blocking the ring sound.
        <button>Enable ringer</button>
      </div>
      <div className="panes">
        <div className="pane center">
          <Box title="From the virtual agent">
            <p className="reason">
              Wants to start home health after a hospital discharge on Monday.
              Has a referral. Prefers mornings.
            </p>
            <p>Summary written by AI. Confirm details with the caller.</p>
          </Box>
          <Box title="Already collected">
            <Facts
              rows={[
                ["Caller", "Jordan Alvarez, confirmed by name"],
                ["Calling for", "Self"],
                ["Asked for", "A person"],
                ["Spoke for", "01:42"],
              ]}
            />
            <details>
              <summary>Read the conversation</summary>
              <p>Virtual agent: How can I help today?</p>
              <p>Caller: I need to set up care after my discharge.</p>
            </details>
          </Box>
        </div>
        <div className="pane aside">
          <Box title="Ringer">
            <div className="stackform">
              <label>
                Volume
                <input type="range" defaultValue="80" />
              </label>
              <label>
                Sound
                <select>
                  <option>Desk phone</option>
                  <option>Soft bell</option>
                </select>
              </label>
              <label className="check">
                <input type="checkbox" />
                Mute the sound, keep the call bar
              </label>
              <button>Test ring</button>
            </div>
          </Box>
        </div>
      </div>
    </>
  );
}

function Recorded() {
  const [paused, set] = useState(false);
  return (
    <>
      <Bar
        tone="live"
        big={jordan}
        status="Connected"
        time="02:13"
        hint={paused ? "Recording paused" : "Recording"}
      >
        <button aria-pressed={paused} onClick={() => set(!paused)}>
          {paused ? "Resume recording" : "Pause recording"}
        </button>
        <button>
          <Icon name="mute" />
          Mute
        </button>
        <button>
          <Icon name="hold" />
          Hold
        </button>
        <button>
          <Icon name="dial" />
          Keypad
        </button>
        <button>
          <Icon name="transfer" />
          Transfer
        </button>
        <button className="hangup">
          <Icon name="phone" />
          Hang up
        </button>
      </Bar>
      <div className="panes">
        <div className="pane center">
          <Box title="Reason for calling">
            <p className="reason">New home health intake after discharge</p>
          </Box>
          <div className="notes">
            <label>
              Notes
              <textarea rows="7" defaultValue="Prefers morning visits." />
            </label>
            <small>
              Saved 1:04 PM. Notes stay with the call if you refresh.
            </small>
          </div>
        </div>
        <div className="pane aside">
          <Box title="On this call">
            <div className="item">
              <strong>Jordan Alvarez</strong>
              <span className="quiet">Caller</span>
            </div>
            <div className="item">
              <strong>Maya Chen</strong>
              <span className="quiet">You</span>
            </div>
            <div className="item">
              <strong>Priya Shah</strong>
              <span className="quiet">Triage Nurse, joined 01:20</span>
              <div className="line">
                <button className="text">Mute</button>
                <button className="text">Remove</button>
              </div>
            </div>
            <button>Add a person</button>
          </Box>
          <Box title="Customer" action={<a href="#customer">Full profile</a>}>
            <Facts
              rows={[
                ["Name", "Jordan Alvarez"],
                ["Phone", "+1 (415) 555-0181"],
                ["Contacts", "4 calls, 2 texts"],
              ]}
            />
          </Box>
          <Box title="Recent activity">
            <Log
              items={[
                ["Text received", "Yesterday", "Asked about visit times"],
                ["Call, resolved", "Dec 18", "Referral status, 04:10"],
              ]}
            />
          </Box>
        </div>
      </div>
    </>
  );
}

const threads = [
  ["Riley Nguyen", "Text", "12:58 PM", "Is the referral packet complete?", 1],
  ["Sam Brooks", "Web chat", "12:51 PM", "I'd like a call this afternoon.", 1],
  ["Jordan Alvarez", "Email", "11:20 AM", "Forms attached.", 0],
];
function Messages() {
  const [on, open] = useState(0);
  const [name, channel, at, text] = threads[on];
  return (
    <div className="panes three">
      <div className="pane worklist">
        <Box title="Messages" action={<span className="count">2</span>}>
          <select aria-label="Channel" className="spaced">
            <option>All channels</option>
            <option>Text</option>
            <option>Web chat</option>
            <option>Email</option>
          </select>
          {threads.map((t, i) => (
            <button
              key={t[0]}
              className="thread"
              aria-pressed={on === i}
              onClick={() => open(i)}
            >
              <span className="between">
                <strong>{t[0]}</strong>
                <span className="quiet">{t[2]}</span>
              </span>
              <span>{t[3]}</span>
              <State tone={t[4] ? "ringing" : ""}>
                {t[1] + (t[4] ? ", unread" : "")}
              </State>
            </button>
          ))}
        </Box>
      </div>
      <div className="pane center">
        <Box
          title={name}
          action={
            <span className="line">
              <button>Call</button>
              <button>Close conversation</button>
            </span>
          }
        >
          <p>{channel}, assigned to you</p>
          <ol className="chat">
            <li>
              <small>
                {name}, {at}
              </small>
              {text}
            </li>
            <li className="ours">
              <small>Maya Chen, delivered</small>
              Thanks for reaching out. I am checking now.
            </li>
          </ol>
          <form className="notes" onSubmit={(e) => e.preventDefault()}>
            <label>
              Reply by {channel.toLowerCase()}
              <textarea rows="3" />
            </label>
            <small>Keep health details out of messages.</small>
            <button className="primary">Send</button>
          </form>
        </Box>
      </div>
      <div className="pane aside">
        <Box title="Customer" action={<a href="#customer">Full profile</a>}>
          <Facts
            rows={[
              ["Name", name],
              ["Texts", "Opted in Dec 2"],
              ["Queue", "Billing"],
            ]}
          />
        </Box>
      </div>
    </div>
  );
}

function Customer() {
  return (
    <div className="page">
      <div className="between">
        <h1>Jordan Alvarez</h1>
        <span className="line">
          <button className="primary">Call</button>
          <button>Send text</button>
        </span>
      </div>
      <div className="halves uneven">
        <Box title="History">
          <Table
            head={["When", "Channel", "Handled by", "Result"]}
            rows={[
              [
                "Today, 1:02 PM",
                "Call in, 02:13",
                "Maya Chen",
                <State tone="live">Connected</State>,
              ],
              ["Yesterday, 4:40 PM", "Text", "Luis Ortega", "Replied"],
              ["Dec 18, 10:12 AM", "Call in, 04:10", "Luis Ortega", "Resolved"],
              [
                "Dec 15, 9:05 AM",
                "Call out, 01:20",
                "Maya Chen",
                "Follow-up needed",
              ],
            ]}
          />
        </Box>
        <Box title="Details" action={<button className="text">Edit</button>}>
          <Facts
            rows={[
              ["Phone", "+1 (415) 555-0181"],
              ["Usual queue", "General Support"],
              ["Texts", "Opted in Dec 2"],
              ["Callback", "None open"],
            ]}
          />
        </Box>
      </div>
    </div>
  );
}

function Reports() {
  return (
    <div className="page">
      <div className="between">
        <h1>Reports</h1>
        <span className="line">
          <select aria-label="Period">
            <option>Last 7 days</option>
            <option>Today</option>
            <option>Last 30 days</option>
          </select>
          <button>Export CSV</button>
        </span>
      </div>
      <Box title="By queue">
        <Table
          head={[
            "Queue",
            "Offered",
            "Answered",
            "Abandoned",
            "In 30s",
            "Average wait",
            "Average handle",
          ]}
          num={[1, 2, 3, 4, 5, 6]}
          rows={[
            ["General Support", "214", "203", "5%", "84%", "00:21", "04:36"],
            [
              "Billing",
              "131",
              "127",
              "3%",
              "88%",
              "00:17",
              "03:52",
            ],
            [
              "Tier 2 Triage",
              "76",
              <>71</>,
              <span className="hot">7%</span>,
              <span className="hot">74%</span>,
              "00:33",
              "06:08",
            ],
          ]}
        />
      </Box>
      <Box title="By person">
        <Table
          head={[
            "Name",
            "Calls",
            "Average handle",
            "Average wrap-up",
            "Time on calls",
          ]}
          num={[1, 2, 3, 4]}
          rows={[
            ["Maya Chen", "148", "04:12", "00:48", "71%"],
            ["Luis Ortega", "126", "03:58", "00:39", "64%"],
            ["Priya Shah", "83", "06:01", "01:12", "68%"],
          ]}
        />
      </Box>
    </div>
  );
}

const steps = [
  [0, "Greeting", "Thanks for calling. Choose from the following options.", ""],
  [0, "Business hours", "Weekdays, 8:00 AM to 6:00 PM", ""],
  [1, "Open: menu", "Caller presses a key", ""],
  [2, "1", "Queue: General Support", ""],
  [2, "2", "Queue: Billing", ""],
  [2, "3", "Queue: Tier 2 Triage", "Nobody covers this queue after 5:00 PM"],
  [2, "No key", "Repeat once, then General Support", ""],
  [1, "Closed: message", "Offer a callback, then end the call", ""],
];
function Menu() {
  const [on, pick] = useState(5);
  return (
    <div className="page">
      <div className="between">
        <h1>Phone menu</h1>
        <span className="line">
          <span className="quiet">Draft, last published Dec 20</span>
          <button>Test with a sample call</button>
          <button>Discard draft</button>
          <button className="primary">Publish</button>
        </span>
      </div>
      <div className="halves uneven">
        <Box title="Main line, +1 (415) 555-0190">
          <div className="steps">
            {steps.map(([depth, key, text, warn], i) => (
              <button
                key={i}
                aria-pressed={on === i}
                style={{ paddingLeft: 10 + depth * 28 }}
                onClick={() => pick(i)}
              >
                <strong>{key}</strong>
                <span>{text}</span>
                {warn && <State tone="held">{warn}</State>}
              </button>
            ))}
          </div>
        </Box>
        <div>
          <Box title={"Edit: " + steps[on][1]}>
            <div className="stackform" key={on}>
              <label>
                Does this
                <input defaultValue={steps[on][2]} />
              </label>
              <label>
                If nobody is free after
                <select>
                  <option>2 minutes, offer a callback</option>
                  <option>5 minutes, try another queue</option>
                </select>
              </label>
              <button>Save step</button>
            </div>
          </Box>
          <Box title="Versions">
            <Log
              items={[
                ["Version 4, live", "Dec 20", "Published by Maya Chen"],
                ["Version 3", "Dec 11", "Published by Maya Chen"],
              ]}
            />
            <button>Restore version 3</button>
          </Box>
        </div>
      </div>
    </div>
  );
}

const admin = {
  People: [
    ["Name", "Role", "Queues", "Phone", ""],
    [
      ["Maya Chen", "Agent", "Intake, Referral", "Saved", "Edit"],
      ["Luis Ortega", "Supervisor", "Referral, Intake", "Saved", "Edit"],
      ["Owen Blake", "Agent", "Intake", "Missing", "Edit"],
    ],
    "Add person",
  ],
  Queues: [
    ["Queue", "Priority", "Longest wait", "Then", ""],
    [
      ["General Support", "5", "3 minutes", "Offer callback", "Edit"],
      ["Billing", "3", "5 minutes", "Keep waiting", "Edit"],
      ["Tier 2 Triage", "8", "1 minute", "General Support", "Edit"],
    ],
    "Add queue",
  ],
  Numbers: [
    ["Number", "Label", "Goes to", "Status", ""],
    [
      ["+1 (415) 555-0190", "Main line", "Phone menu", "On", "Edit"],
      ["+1 (415) 555-0191", "Triage direct", "Tier 2 Triage", "On", "Edit"],
    ],
    "Add number route",
  ],
  Hours: [
    ["Schedule", "Days", "Open", "Close", ""],
    [
      ["Regular", "Monday to Friday", "8:00 AM", "6:00 PM", "Edit"],
      ["Holiday", "December 25", "Closed", "Closed", "Edit"],
    ],
    "Add schedule",
  ],
  Outcomes: [
    ["Outcome", "Used by", "Notes needed", "On", ""],
    [
      ["Resolved", "All queues", "No", "Yes", "Edit"],
      ["Follow-up needed", "All queues", "Yes", "Yes", "Edit"],
    ],
    "Add outcome",
  ],
  Recording: [
    ["Queue", "Record", "Tell the caller", "Keep for", ""],
    [
      ["General Support", "On", "Yes", "90 days", "Edit"],
      ["Tier 2 Triage", "Off", "Not needed", "Not kept", "Edit"],
    ],
    "",
  ],
  "Activity log": [
    ["When", "Who", "Did", "Where", ""],
    [
      ["1:04 PM", "Maya Chen", "Published version 4", "Phone menu", ""],
      [
        "12:40 PM",
        "Luis Ortega",
        "Changed status for Owen Blake",
        "Supervisor",
        "",
      ],
    ],
    "",
  ],
};
function Admin() {
  const [tab, set] = useState("People");
  const [head, rows, add] = admin[tab];
  return (
    <div className="page">
      <h1>Setup</h1>
      <div className="sided">
        <div className="sidelist" role="group" aria-label="Setup sections">
          {Object.keys(admin).map((k) => (
            <button key={k} aria-pressed={k === tab} onClick={() => set(k)}>
              {k}
            </button>
          ))}
        </div>
        <Box title={tab} action={add && <button>{add}</button>}>
          <Table
            head={head}
            rows={rows.map((r) =>
              r.map((c, i) =>
                c === "Edit" ? (
                  <button key={i} className="text" aria-label={"Edit " + r[0]}>
                    Edit
                  </button>
                ) : c === "Missing" ? (
                  <span key={i} className="problem">
                    {c}
                  </span>
                ) : (
                  c
                ),
              ),
            )}
          />
        </Box>
      </div>
    </div>
  );
}

function Recordings() {
  return (
    <div className="page">
      <h1>History</h1>
      <Box title="Jordan Alvarez, Dec 18">
        <Facts
          rows={[
            ["Queue", "Billing"],
            ["Agent", "Luis Ortega"],
            ["Outcome", "Resolved"],
            ["Notes", "Packet confirmed. No further action."],
          ]}
        />
      </Box>
      <Box
        title="Recording"
        action={<span className="quiet">Deleted automatically Mar 18</span>}
      >
        <div className="player">
          <button className="primary">Play</button>
          <time>00:00</time>
          <input type="range" aria-label="Position" defaultValue="0" />
          <time>04:10</time>
        </div>
        <p>
          Paused from 01:12 to 01:40. Playback is written to the activity log.
        </p>
        <button>Delete recording</button>
      </Box>
    </div>
  );
}

function GoLive() {
  const items = [
    ["Voice API key accepted", 1, "Checked 1:02 PM"],
    ["Inbound number reaches the phone menu", 1, "Checked 1:02 PM"],
    ["Webhook signatures enforced", 1, "Checked 1:02 PM"],
    ["Every person has a working phone", 0, "Owen Blake has no phone saved"],
    [
      "Every queue is covered during open hours",
      0,
      "Tier 2 Triage is empty after 5:00 PM",
    ],
    [
      "A person has heard a real call end to end",
      0,
      "Needs someone to place a test call",
    ],
  ];
  return (
    <div className="page">
      <h1>Go live</h1>
      <p>3 of 6 done</p>
      <Box title="Before you take calls">
        {items.map(([title, ok, info]) => (
          <div className="check-row" key={title}>
            <strong>{title}</strong>
            <State tone={ok ? "live" : "held"}>{ok ? "Done" : "To do"}</State>
            <p>{info}</p>
          </div>
        ))}
      </Box>
    </div>
  );
}

const screens = {
  ringing: ["Ringing and AI handoff", Ringing],
  call: ["Recording and conference", Recorded],
  messages: ["Messages", Messages],
  customer: ["Customer", Customer],
  recordings: ["Playback", Recordings],
  reports: ["Reports", Reports],
  menu: ["Phone menu", Menu],
  admin: ["Setup", Admin],
  golive: ["Go live", GoLive],
};
export default function Preview() {
  const [page, set] = useState("ringing");
  useEffect(() => {
    const route = () => {
      const key = location.hash.slice(1);
      set(Object.hasOwn(screens, key) ? key : "ringing");
    };
    route();
    window.addEventListener("hashchange", route);
    return () => window.removeEventListener("hashchange", route);
  }, []);
  const Screen = screens[page][1];
  return (
    <div className="cc preview" data-theme="system">
      <div className="frame">
      <aside className="side" aria-label="Preview">
        <div className="top">
          <strong className="product">Design preview</strong>
          <nav aria-label="Preview screens">
            {Object.entries(screens).map(([k, [title]]) => (
              <a
                key={k}
                href={"#" + k}
                aria-current={page === k ? "page" : undefined}
              >
                {title}
              </a>
            ))}
          </nav>
        </div>
        <div className="worklist" />
        <footer>
          <strong>Not connected</strong>
          <span>Fictional data. Buttons here do nothing.</span>
        </footer>
      </aside>
      <div className="sheet">
        <main className="flush">
          <Screen />
        </main>
      </div>
      </div>
    </div>
  );
}
