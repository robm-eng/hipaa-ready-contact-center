// Busy: several calls at once, lanes x waves (see softphone/NOTES-C2.md).
// Lane 1 Maya incoming caller_a, lane 2 Luis outgoing, lane 3 Priya incoming
// caller_b, lane 4 Owen outgoing. Outgoing lanes dial first, then incoming
// callers are placed 2 s apart. Whichever free person the app offers a call to
// is read from app state (never assumed). All lanes stay connected at once for
// at least 20 s; first incoming lane mutes 6 s, first outgoing lane holds 6 s;
// other lanes stay audible. Endings alternate staff / caller. Every call is
// checked for sound both ways, no cross-talk, wrap-up, Available staff and no
// open lines.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");
const checks = require("../checks.cjs");
const timesHelpers = require("./t-times.cjs");
const { CALL_BUTTON_NAME } = require("../selectors.cjs");

const RING_BEFORE_ANSWER_MS = 5000;
const OVERLAP_WINDOW_MS = 20000;
const OVERLAP_MIN_MS = 15000;
// Live staff sound is one sentence every 5 to 6 s, so live windows are longer.
const LIVE = !process.env.SOFTPHONE_FAKE_TELNYX_URL && process.env.SOFTPHONE_LOCAL !== "1";
const CONTROL_MS = LIVE ? 12000 : 6000;
const SETTLE_MS = 900;
const SOUND_MIN_MS = LIVE ? 14000 : 6500;
const APP_WAIT_MS = LIVE ? 30000 : 15000;

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return out;
}

const LANE_ORDER = [
  { lane: 1, staffKey: "maya", kind: "incoming", callerKey: "caller_a" },
  { lane: 2, staffKey: "luis", kind: "outgoing", callerKey: "caller_a" },
  { lane: 3, staffKey: "priya", kind: "incoming", callerKey: "caller_b" },
  { lane: 4, staffKey: "owen", kind: "outgoing", callerKey: "caller_a" },
];

function holdFramesOf(room) {
  return Number(
    room?.stats?.holdFramesSent ??
      room?.metrics?.holdFramesSent ??
      room?.metrics?.holdToneFrames ??
      0,
  );
}

function controlOf(room) {
  if (room && typeof room.hold === "boolean" && Array.isArray(room.talk)) {
    return { hold: room.hold, talk: room.talk };
  }
  return room?.control || { hold: false, talk: [] };
}

function callsOf(st) {
  return st?.snapshot?.calls || [];
}
function legsOf(st) {
  return st?.snapshot?.legs || [];
}
function agentsOf(st) {
  return st?.snapshot?.agents || [];
}

function customerCcid(st, callId) {
  const leg = legsOf(st).find((l) => l.work_item_id === callId && l.leg_role === "customer" && l.call_control_id);
  return leg?.call_control_id || null;
}

function callByCcid(st, ccid) {
  const leg = legsOf(st).find((l) => l.call_control_id === ccid && l.leg_role === "customer");
  if (!leg) return null;
  return callsOf(st).find((c) => c.id === leg.work_item_id) || null;
}

// Map placed incoming callers to app calls: first by the caller leg control
// id recorded on the app leg, else by order (incoming calls created since the
// wave started, paired oldest first in placement order).
function resolveInboundCalls(st, entries, claimedCallIds, waveStartMs) {
  for (const e of entries) {
    if (e.callId) continue;
    const byCcid = callByCcid(st, e.ccid);
    if (byCcid && !claimedCallIds.has(byCcid.id)) {
      e.callId = byCcid.id;
      claimedCallIds.add(e.callId);
    }
  }
  const unresolved = entries.filter((e) => !e.callId).sort((a, b) => a.placedAt - b.placedAt);
  if (!unresolved.length) return;
  const candidates = callsOf(st)
    .filter(
      (c) =>
        c.direction === "inbound" &&
        c.caller_number === config.CALLER_FROM &&
        Date.parse(c.created_at || 0) >= waveStartMs - 3000 &&
        !claimedCallIds.has(c.id),
    )
    .sort((a, b) => Date.parse(a.created_at || 0) - Date.parse(b.created_at || 0));
  for (const e of unresolved) {
    const c = candidates.shift();
    if (!c) continue;
    e.callId = c.id;
    claimedCallIds.add(e.callId);
    const cc = customerCcid(st, c.id);
    if (cc && !e.ccid) e.ccid = cc;
  }
}

async function waitEnabled(page, re, timeoutMs = 10000) {
  const btn = page.getByRole("button", { name: re }).first();
  await btn.waitFor({ state: "visible", timeout: timeoutMs });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await btn.isEnabled().catch(() => false)) return btn;
    await config.sleep(80);
  }
  throw new Error(`button ${re} not enabled after ${timeoutMs}ms`);
}

async function waitVisible(page, re, timeoutMs = 5000) {
  const btn = page.getByRole("button", { name: re }).first();
  await btn.waitFor({ state: "visible", timeout: timeoutMs });
  return btn;
}

function userTextInWindow(messages, fromMs, toMs, { clickAtMs = null, marker = "" } = {}) {
  return (messages || [])
    .filter((m) => m.role === "user")
    .filter((m) => !checks.cutOffByClick(m, clickAtMs, marker))
    .filter((m) => checks.messagesInWindow([m], { fromMs, toMs }).length > 0)
    .map((m) => m.text)
    .join(" ")
    .trim();
}

// Live only: resolve each call's own conversation transcript. First match by
// the call control id in conversation metadata; for outgoing calls whose id
// differs, match an unclaimed outgoing conversation whose staff speech has the
// lane's own staff marker. Each conversation is used by one lane only.
async function resolveLiveTranscripts(entries, waveStartMs, timeoutMs = 30000) {
  const liveOps = require("../live/live-ops.cjs");
  const usedConversationIds = new Set();
  const deadline = Date.now() + timeoutMs;
  for (const entry of entries) {
    for (;;) {
      if (!entry.liveMessages) {
        try {
          const res = await liveOps.readConversationMessagesForCall({
            callControlId: entry.ccid,
            sinceMs: waveStartMs - 5000,
          });
          if (res.conversationId && !usedConversationIds.has(res.conversationId)) {
            entry.liveMessages = res.caller;
            entry.liveConversationId = res.conversationId;
            entry.liveMatchedBy = "call_control_id";
            usedConversationIds.add(res.conversationId);
          }
        } catch {}
      }
      if (entry.liveMessages || Date.now() >= deadline) break;
      await config.sleep(1000);
    }
  }
  for (const entry of entries.filter((e) => !e.liveMessages)) {
    for (;;) {
      try {
        const rows = await liveOps.listConversationsSince(waveStartMs - 5000);
        for (const row of rows) {
          if (usedConversationIds.has(row.id)) continue;
          let messages = [];
          try {
            messages = await liveOps.readConversationById(row.id);
          } catch {
            continue;
          }
          const userText = messages
            .filter((m) => m.role === "user")
            .map((m) => m.text)
            .join(" ");
          if (checks.markerHits(userText, config.STAFF[entry.staffKey].marker).ok) {
            entry.liveMessages = messages;
            entry.liveConversationId = row.id;
            entry.liveMatchedBy = "staff_marker";
            usedConversationIds.add(row.id);
            break;
          }
        }
      } catch {}
      if (entry.liveMessages || Date.now() >= deadline) break;
      await config.sleep(1000);
    }
  }
  return { usedConversationIds };
}

runTest({
  id: "busy",
  maxSeconds: 90 + 170 * config.busyWaves(),
  async run(ctx) {
    const lanes = LANE_ORDER.slice(0, config.busyLanes()).map((l) => ({
      ...l,
      agentId: config.STAFF[l.staffKey].agentId,
    }));
    const waves = config.busyWaves();
    const activeStaffs = [];
    const allPlacedCcids = new Set();
    const endedCcids = new Set();
    const callLines = [];
    let totalMs = 0;
    let owen = null;
    const agentToLane = new Map(lanes.map((l) => [l.agentId, l]));
    const readState = () => {
      const staff = activeStaffs.find((s) => s.page && !s.page.isClosed()) || activeStaffs[0];
      return ctx.appState(staff);
    };
    const seconds = (ms) => Math.round(ms / 100) / 10;
    const recorder = timesHelpers.createTimingRecorder();
    const record = recorder.record;
    const busyTag = ` (${lanes.length} at once)`;
    const refusalTrackers = [];
    const draftSinks = new Map();

    try {
      // 1. One browser per lane staff person, signed in once, open for all waves.
      await Promise.all(
        lanes.map(async (lane) => {
          try {
            lane.staff = await ctx.launchStaff(lane.staffKey);
          } catch (error) {
            lane.launchError = String(error.message || error).slice(0, 200);
          }
        }),
      );
      const failedLaunch = lanes.filter((l) => !l.staff);
      if (failedLaunch.length) {
        throw new Error(
          "could not launch staff browser: " + failedLaunch.map((l) => `${l.staffKey}: ${l.launchError}`).join("; "),
        );
      }
      for (const lane of lanes) {
        activeStaffs.push(lane.staff);
        refusalTrackers.push(timesHelpers.attachPressRefusalTracker(lane.staff));
      }

      await Promise.all(
        lanes.map(async (lane) => {
          const mic = await lane.staff.enableMic({ timeoutMs: ctx.local ? 12000 : 20000 });
          ctx.check(
            mic.ready,
            `${lane.staffKey} microphone is ready`,
            mic.blocked ? "blocked" : mic.timeout ? "timeout" : "",
          );
        }),
      );

      // Owen is seeded Away: make him Available through the page at the start.
      owen = lanes.find((l) => l.staffKey === "owen")?.staff || null;
      for (const lane of lanes) {
        if (await lane.staff.clearLeftoverWrapUp().catch(() => false)) ctx.note(`${lane.staffKey}: finished a wrap-up left by an earlier group`);
      }
      if (owen) await owen.setAvailability("Available");
      for (const lane of lanes) {
        if (lane === lanes.find((l) => l.staffKey === "owen")) continue;
        const status = agentsOf(await readState()).find((a) => a.id === lane.agentId)?.status;
        if (status !== "Available") {
          ctx.note(`${lane.staffKey} was ${status}, set to Available`);
          await lane.staff.setAvailability("Available");
        }
      }
      await ctx.waitFor(
        async () => {
          const st = await readState();
          const agents = agentsOf(st);
          return lanes.every((l) => agents.find((a) => a.id === l.agentId)?.status === "Available");
        },
        { timeoutMs: APP_WAIT_MS, intervalMs: 150, label: "all lane staff Available" },
      );

      // Per-lane status-change timings under load: all lanes switch Away and
      // back to Available together, timed by the same in-page press helper the
      // times test uses. Fill each dial field first so Available shows an
      // enabled Call button.
      await Promise.all(
        lanes.map(async (lane) => {
          await timesHelpers.installHelpers(lane.staff.page);
          const input = lane.staff.page.getByLabel(/Contact or phone number/i).first();
          await input.waitFor({ state: "visible", timeout: 10000 });
          await input.fill(config.CALLER_FROM);
        }),
      );
      for (const target of ["Away", "Available"]) {
        const results = await Promise.all(
          lanes.map(async (lane) => {
            const res = await timesHelpers.pressAndWait(lane.staff.page, {
              action: () =>
                lane.staff.page.locator('select[aria-label="Availability" i]').first().selectOption(target),
              condition: "availabilitySettled",
              arg: target,
              timeoutMs: 20000,
              events: ["change"],
            });
            ctx.check(
              res.ok && res.ms != null,
              `wave 0 ${lane.staffKey}: status change to ${target} settles under load`,
              res.ok ? `${res.ms} ms` : "timeout",
            );
            if (res.ok) record(`status change alone: press→settled & usable${busyTag}`, res.ms, `to ${target}`);
            return res;
          }),
        );
        if (!results.every((r) => r.ok)) throw new Error(`status change to ${target} timed out for a lane`);
      }

      for (let wave = 1; wave <= waves; wave += 1) {
        const waveStart = Date.now();
        const entries = [];
        const claimedCallIds = new Set();
        let overlapMs = null;
        const ordered = () => [...entries].sort((a, b) => a.laneNumber - b.laneNumber);

        const checkEntry = (entry, cond, label, detail = "") => {
          const ok = ctx.check(
            Boolean(cond),
            `wave ${wave} lane ${entry.laneNumber} ${entry.staffKey}: ${label}`,
            detail || null,
          );
          if (!ok) entry.problems.push(`${label}${detail ? " (" + detail + ")" : ""}`);
          return ok;
        };
        const waveFail = (label, detail = "") => {
          const ok = ctx.check(false, `wave ${wave}: ${label}`, detail || null);
          if (!ok) for (const e of entries) e.problems.push(`${label}${detail ? " (" + detail + ")" : ""}`);
        };

        try {
          // 2. Outgoing lanes dial first so those staff are busy. Time the
          // real Call press to the Calling/Ringing label in each page.
          const outgoing = lanes.filter((l) => l.kind === "outgoing");
          await Promise.all(
            outgoing.map(async (lane) => {
              lane.dialClickAt = Date.now();
              try {
                const res = await timesHelpers.pressAndWait(lane.staff.page, {
                  action: async () => {
                    const input = lane.staff.page.getByLabel(/Contact or phone number/i).first();
                    await input.waitFor({ state: "visible", timeout: 10000 });
                    await input.fill(config.CALLER_FROM);
                    const btn = await waitEnabled(lane.staff.page, CALL_BUTTON_NAME, 8000);
                    await btn.click();
                  },
                  condition: "statusMatches",
                  arg: { re: "Calling|Ringing|Dialing" },
                  timeoutMs: 20000,
                });
                if (res.pressEpoch != null) lane.dialClickAt = res.pressEpoch;
                if (res.ok && res.ms != null) {
                  record(
                    `outgoing: Call→ringing on screen${busyTag}`,
                    res.ms,
                    `lane ${lane.lane} ${lane.staffKey} label "${res.text}"`,
                  );
                  ctx.check(
                    true,
                    `wave ${wave} lane ${lane.lane} ${lane.staffKey}: Call press shows Calling/Ringing on screen`,
                    `${res.ms} ms (${res.text})`,
                  );
                } else {
                  ctx.check(
                    false,
                    `wave ${wave} lane ${lane.lane} ${lane.staffKey}: Call press shows Calling/Ringing on screen`,
                    "timeout",
                  );
                }
              } catch (error) {
                waveFail(`outgoing dial from ${lane.staffKey} failed`, String(error.message || error).slice(0, 140));
              }
            }),
          );
          await ctx.waitFor(
            async () => {
              const st = await readState();
              let ready = true;
              for (const lane of outgoing) {
                let entry = entries.find((x) => x.staffKey === lane.staffKey && x.type === "outgoing");
                if (!entry) {
                  const call = callsOf(st)
                    .filter(
                      (c) =>
                        c.direction === "outbound" &&
                        c.agent_id === lane.agentId &&
                        Date.parse(c.created_at || 0) >= waveStart - 2000,
                    )
                    .sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))[0];
                  if (!call) {
                    ready = false;
                    continue;
                  }
                  entry = {
                    wave,
                    staffKey: lane.staffKey,
                    agentId: lane.agentId,
                    laneNumber: lane.lane,
                    type: "outgoing",
                    callerKey: lane.callerKey,
                    staff: lane.staff,
                    callId: call.id,
                    call,
                    dialClickAt: lane.dialClickAt,
                    placedAt: lane.dialClickAt,
                    problems: [],
                  };
                  const cc = customerCcid(st, call.id);
                  if (cc) {
                    entry.ccid = cc;
                    allPlacedCcids.add(cc);
                  }
                  entries.push(entry);
                }
                const call = callsOf(st).find((c) => c.id === entry.callId);
                if (call) {
                  entry.call = call;
                  if (!entry.ccid) {
                    const cc = customerCcid(st, call.id);
                    if (cc) {
                      entry.ccid = cc;
                      allPlacedCcids.add(cc);
                    }
                  }
                }
                if (call && call.state === "bridged" && call.connected_at) {
                  if (!entry.bridgedObservedAt) entry.bridgedObservedAt = Date.now();
                } else {
                  ready = false;
                }
              }
              return ready;
            },
            {
              timeoutMs: ctx.local ? 20000 : 30000,
              intervalMs: 120,
              label: `wave ${wave} outgoing calls bridged`,
            },
          );
          for (const entry of entries) {
            if (entry.ccid) continue;
            if (!ctx.local) continue;
            const fake = await ctx.fakeCalls();
            const used = new Set(entries.map((x) => x.ccid).filter(Boolean));
            const row = (fake?.calls || [])
              .filter(
                (c) =>
                  c.direction === "outbound" &&
                  c.to === config.CALLER_FROM &&
                  (c.createdAt || 0) >= waveStart - 2000 &&
                  !used.has(c.callControlId),
              )
              .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))[0];
            if (row) {
              entry.ccid = row.callControlId;
              allPlacedCcids.add(entry.ccid);
            }
          }

          // 3. Incoming callers are placed 2 s apart.
          const incomingDefs = lanes.filter((l) => l.kind === "incoming");
          const placedEntries = [];
          for (let i = 0; i < incomingDefs.length; i += 1) {
            if (i > 0) await config.sleep(2000);
            const placed = await ctx.placeInbound({ caller: incomingDefs[i].callerKey, from: config.CALLER_FROM });
            allPlacedCcids.add(placed.callControlId);
            placedEntries.push({
              callerKey: incomingDefs[i].callerKey,
              ccid: placed.callControlId,
              placedAt: Date.now(),
            });
          }
          const offered = async () => {
            const st = await readState();
            resolveInboundCalls(st, placedEntries, claimedCallIds, waveStart);
            let all = true;
            for (const e of placedEntries) {
              if (!e.callId) {
                all = false;
                continue;
              }
              const call = callsOf(st).find((c) => c.id === e.callId);
              e.call = call;
              if (call && !e.ccid) {
                const cc = customerCcid(st, call.id);
                if (cc) e.ccid = cc;
              }
              const offeredAgent =
                call && (call.offered_agent_id || (call.state === "agent_ringing" ? call.agent_id : null));
              if (call && ["queued", "agent_ringing"].includes(call.state) && offeredAgent) {
                e.offeredAgentId = offeredAgent;
                if (!e.ringStateObservedAt) e.ringStateObservedAt = Date.now();
              } else {
                all = false;
              }
            }
            return all;
          };
          try {
            await ctx.waitFor(offered, {
              timeoutMs: ctx.local ? 15000 : 20000,
              intervalMs: 120,
              label: `wave ${wave} incoming calls offered`,
            });
          } catch (error) {
            if (ctx.local) throw error;
            for (const e of placedEntries) {
              if (!e.offeredAgentId) {
                try {
                  await ctx.sendCallerDtmf(e.ccid, "1");
                } catch {}
              }
            }
            ctx.note(`wave ${wave} script pressed 1 on caller legs`, { afterMs: 20000 });
            await ctx.waitFor(offered, {
              timeoutMs: 45000,
              intervalMs: 150,
              label: `wave ${wave} incoming calls offered after script pressed 1`,
            });
          }

          // Read from app state who got which call. Never assume.
          for (const e of placedEntries) {
            const lane = agentToLane.get(e.offeredAgentId);
            const call = callsOf(await readState()).find((c) => c.id === e.callId) || e.call;
            const entry = {
              wave,
              staffKey: lane ? lane.staffKey : e.offeredAgentId,
              agentId: e.offeredAgentId,
              laneNumber: lane ? lane.lane : 0,
              type: "incoming",
              callerKey: e.callerKey,
              staff: lane ? lane.staff : null,
              callId: e.callId,
              ccid: e.ccid,
              call,
              placedAt: e.placedAt,
              offeredAgentId: e.offeredAgentId,
              ringStateObservedAt: e.ringStateObservedAt,
              problems: [],
            };
            entries.push(entry);
            if (!lane || lane.kind !== "incoming") {
              checkEntry(entry, false, "incoming call was offered to a free incoming person", `offered=${e.offeredAgentId}`);
            }
          }

          // 4. Ring at least 5 s in the browser, then Answer.
          const incomingEntries = ordered().filter((e) => e.type === "incoming");
          for (const entry of incomingEntries) {
            if (!entry.staff) throw new Error(`no signed-in page for ${entry.staffKey}`);
            await entry.staff.waitForOffer({ timeoutMs: ctx.local ? 6000 : 60000 });
            entry.ringStartAt = Date.now();
            ctx.check(await entry.staff.offerVisible(), `wave ${wave} lane ${entry.laneNumber} ${entry.staffKey}: incoming call rings in the browser`);
          }
          for (const entry of incomingEntries) {
            await entry.staff.drain().catch(() => {});
            entry.staff.chunks.length = 0;
          }
          for (const entry of incomingEntries) {
            const ringUntil = entry.ringStartAt + RING_BEFORE_ANSWER_MS;
            const left = ringUntil - Date.now();
            if (left > 0) await config.sleep(left);
            await timesHelpers.armPress(entry.staff.page, ["click"]);
            entry.answerClickAt = Date.now();
            await entry.staff.answer();
            const pressEpoch = await entry.staff.page
              .evaluate(() => window.__times?.pressEpoch ?? null)
              .catch(() => null);
            if (pressEpoch != null) entry.answerClickAt = pressEpoch;
          }

          // Wait for every lane to be bridged at the same time.
          await ctx.waitFor(
            async () => {
              const st = await readState();
              let all = entries.length === lanes.length;
              for (const entry of entries) {
                const call = callsOf(st).find((c) => c.id === entry.callId);
                if (call) {
                  entry.call = call;
                  if (!entry.ccid) {
                    const cc = customerCcid(st, call.id);
                    if (cc) {
                      entry.ccid = cc;
                      allPlacedCcids.add(cc);
                    }
                  }
                }
                if (call && call.state === "bridged" && call.connected_at) {
                  if (!entry.bridgedObservedAt) entry.bridgedObservedAt = Date.now();
                } else {
                  all = false;
                }
              }
              return all;
            },
            { timeoutMs: APP_WAIT_MS, intervalMs: 120, label: `wave ${wave} all lanes bridged at once` },
          );
          const allConnectedAt = Math.max(...entries.map((e) => e.bridgedObservedAt || Date.now()));
          for (const entry of entries) {
            const clickAt = entry.type === "outgoing" ? entry.dialClickAt : entry.answerClickAt;
            // Live: the app's own connected time, because polling adds a second or more.
            const connectedAt = (LIVE && Date.parse(entry.call?.connected_at)) || entry.bridgedObservedAt || allConnectedAt;
            entry.connectMs = Math.max(0, connectedAt - (clickAt || allConnectedAt));
            checkEntry(entry, entry.call?.agent_id === entry.agentId, "staff owns the call", `agent_id=${entry.call?.agent_id}`);
            checkEntry(entry, Boolean(entry.ccid), "caller leg control id known");
            if (!entry.ccid) throw new Error(`wave ${wave} lane ${entry.laneNumber}: no caller leg control id for call ${entry.callId}`);
          }

          // 4b. Incoming lanes: Answer press -> first caller sound in the
          // browser speaker tap (same measurement as the times test).
          for (const entry of incomingEntries) {
            try {
              const soundAt = await timesHelpers.waitAudible(ctx, entry.staff, entry.answerClickAt - 20, {
                timeoutMs: LIVE ? 15000 : 10000,
                label: `wave ${wave} lane ${entry.laneNumber} first caller sound after Answer`,
              });
              const ms = Math.max(0, soundAt - entry.answerClickAt);
              const soundSplit = await timesHelpers.captureSoundSplit(entry.staff, entry.answerClickAt, soundAt, {
                afterMs: entry.answerClickAt - 20,
              });
              record(
                `incoming: Answer→first caller sound (browser playback)${busyTag}`,
                ms,
                `lane ${entry.laneNumber} ${entry.staffKey}; ring waited 5 s before Answer; ${timesHelpers.formatSoundSplit(soundSplit)}`,
                { soundSplit },
              );
              checkEntry(
                entry,
                true,
                "Answer→first caller sound",
                `${ms.toFixed(1)} ms (${timesHelpers.formatSoundSplit(soundSplit)})`,
              );
            } catch (error) {
              checkEntry(entry, false, "Answer→first caller sound", String(error.message || error).slice(0, 140));
            }
          }

          // 5. During the shared overlap: first incoming lane mutes 6 s, first
          // outgoing lane holds 6 s; other lanes must stay audible.
          const muteEntry = ordered().find((e) => e.type === "incoming") || null;
          const holdEntry = ordered().find((e) => e.type === "outgoing") || null;
          let controlStartAt = null;
          let mutedVisibleAt = null;
          let heldVisibleAt = null;
          let unmuteClickAt = null;
          let resumeClickAt = null;
          let mutedConfirmedAt = null;
          let heldConfirmedAt = null;
          let mutedConfirmed = false;
          let holdSetConfirmed = false;
          let holdResumedConfirmed = false;
          let holdFramesBefore = 0;
          let muteFrom = null;
          let muteTo = null;
          let holdFrom = null;
          let holdTo = null;
          let ctrlFrom = null;
          let ctrlTo = null;
          if (muteEntry && holdEntry) {
            const muteBtn = await waitEnabled(muteEntry.staff.page, /^Mute$/, 10000);
            const holdBtn = await waitEnabled(holdEntry.staff.page, /^Hold$/, 10000);
            holdFramesBefore = holdFramesOf(await ctx.relayRoom(holdEntry.callId));
            await timesHelpers.armPress(holdEntry.staff.page, ["click"]);
            controlStartAt = Date.now();
            await Promise.all([muteBtn.click(), holdBtn.click()]);
            [mutedVisibleAt, heldVisibleAt] = await Promise.all([
              waitVisible(muteEntry.staff.page, /^Unmute$/, 4000).then(() => Date.now()),
              waitVisible(holdEntry.staff.page, /^Resume$/, 4000).then(() => Date.now()),
            ]);
            const holdPressEpoch = await holdEntry.staff.page
              .evaluate(() => window.__times?.pressEpoch ?? null)
              .catch(() => null);
            if (holdPressEpoch != null && heldVisibleAt >= holdPressEpoch) {
              const holdMs = heldVisibleAt - holdPressEpoch;
              record(`Hold→On hold on screen${busyTag}`, holdMs, `lane ${holdEntry.laneNumber} ${holdEntry.staffKey}`);
              checkEntry(holdEntry, true, "Hold→On hold on screen", `${holdMs.toFixed(1)} ms`);
            } else {
              checkEntry(holdEntry, false, "Hold→On hold on screen", "no press epoch");
            }
            try {
              await ctx.waitFor(
                async () => {
                  const room = await ctx.relayRoom(muteEntry.callId);
                  return Boolean((room?.browsers || []).some((b) => b && b.muted === true));
                },
                { timeoutMs: 5000, intervalMs: 100, label: `wave ${wave} relay records the muted browser` },
              );
              mutedConfirmed = true;
            } catch {}
            try {
              await ctx.waitFor(
                async () => {
                  const room = await ctx.relayRoom(holdEntry.callId);
                  const ctl = controlOf(room);
                  return ctl.hold === true && Array.isArray(ctl.talk) && ctl.talk.length === 0;
                },
                { timeoutMs: 5000, intervalMs: 100, label: `wave ${wave} relay puts the held call on hold` },
              );
              holdSetConfirmed = true;
            } catch {}
            mutedConfirmedAt = Date.now();
            heldConfirmedAt = Date.now();
            const remaining = controlStartAt + CONTROL_MS - Date.now();
            if (remaining > 0) await config.sleep(remaining);
            const unmuteBtn = muteEntry.staff.page.getByRole("button", { name: /^Unmute$/ }).first();
            const resumeBtn = holdEntry.staff.page.getByRole("button", { name: /^Resume$/ }).first();
            unmuteClickAt = Date.now();
            resumeClickAt = Date.now();
            await Promise.all([unmuteBtn.click(), resumeBtn.click()]);
            await Promise.all([
              waitVisible(muteEntry.staff.page, /^Mute$/, 4000),
              waitVisible(holdEntry.staff.page, /^Hold$/, 4000),
            ]);
            try {
              await ctx.waitFor(
                async () => {
                  const room = await ctx.relayRoom(muteEntry.callId);
                  return (room?.browsers || []).length > 0 && (room.browsers || []).every((b) => b.muted !== true);
                },
                { timeoutMs: 5000, intervalMs: 100, label: `wave ${wave} relay records the browser unmuted` },
              );
            } catch {}
            try {
              await ctx.waitFor(
                async () => {
                  const room = await ctx.relayRoom(holdEntry.callId);
                  const ctl = controlOf(room);
                  return ctl.hold === false && Array.isArray(ctl.talk) && ctl.talk.includes(holdEntry.agentId);
                },
                { timeoutMs: 5000, intervalMs: 100, label: `wave ${wave} relay resumes the held call` },
              );
              holdResumedConfirmed = true;
            } catch {}
            checkEntry(muteEntry, mutedConfirmed, "relay confirms Mute");
            checkEntry(holdEntry, holdSetConfirmed, "relay confirms Hold");
            checkEntry(holdEntry, holdResumedConfirmed, "relay confirms Resume");
            muteFrom = Math.max(mutedVisibleAt, mutedConfirmedAt) + SETTLE_MS;
            muteTo = Math.max(muteFrom + 1000, unmuteClickAt - 100);
            holdFrom = Math.max(heldVisibleAt, heldConfirmedAt) + SETTLE_MS;
            holdTo = Math.max(holdFrom + 1000, resumeClickAt - 100);
            ctrlFrom = Math.max(mutedVisibleAt, heldVisibleAt, mutedConfirmedAt, heldConfirmedAt) + SETTLE_MS;
            ctrlTo = Math.max(ctrlFrom + 1000, Math.min(unmuteClickAt, resumeClickAt) - 100);
          }
          // 5b. Notes saved per lane while all calls are still connected:
          // typing stops -> draft POST HTTP 200 + /api/state read-back (same
          // measurement as the times test; the page has no saved badge).
          await Promise.all(
            ordered().map(async (entry) => {
              try {
                const page = entry.staff.page;
                if (!draftSinks.has(entry.staffKey)) {
                  await timesHelpers.installNoteInputTimer(page);
                  const sink = [];
                  const off = timesHelpers.attachDraftResponseListener(page, sink);
                  draftSinks.set(entry.staffKey, { sink, off });
                }
                const { sink } = draftSinks.get(entry.staffKey);
                const suffix = ` busy w${wave} lane${entry.laneNumber}.`;
                const res = await timesHelpers.typeNoteAndWaitSaved(ctx, entry.staff, {
                  draftSink: sink,
                  suffix,
                  timeoutMs: LIVE ? 20000 : 15000,
                });
                let saved = false;
                try {
                  await ctx.waitFor(
                    async () => {
                      const st = await ctx.appState(entry.staff);
                      const row = (st.drafts || []).find((d) => d.call_id === entry.callId);
                      saved = Boolean(row && typeof row.notes === "string" && row.notes.includes(suffix.trim()));
                      return saved;
                    },
                    { timeoutMs: 15000, intervalMs: 150, label: `wave ${wave} lane ${entry.laneNumber} draft read-back` },
                  );
                } catch {}
                const ok = res.resp?.status === 200 && saved && res.ms != null;
                if (ok) {
                  record(
                    `notes: typing stop→saved (HTTP 200, no UI badge)${busyTag}`,
                    res.ms,
                    `lane ${entry.laneNumber} ${entry.staffKey}`,
                  );
                }
                checkEntry(
                  entry,
                  ok,
                  "notes: typing stop→saved (HTTP 200, no UI badge)",
                  `ms=${timesHelpers.fmtMs(res.ms)} status=${res.resp?.status} readBack=${saved}`,
                );
              } catch (error) {
                checkEntry(entry, false, "notes: typing stop→saved (HTTP 200, no UI badge)", String(error.message || error).slice(0, 140));
              }
            }),
          );

          const settledAt = Date.now();
          const soundFrom = settledAt + SETTLE_MS;
          const soundTo = soundFrom + SOUND_MIN_MS;
          const overlapEndTarget = Math.max(allConnectedAt + OVERLAP_WINDOW_MS, soundTo + 200);
          const waitLeft = overlapEndTarget - Date.now();
          if (waitLeft > 0) await config.sleep(waitLeft);

          // 6. Endings alternate by lane: 1 staff, 2 caller, 3 staff, 4 caller.
          const earliestEndAt = Date.now();
          for (const entry of ordered()) {
            entry.endInitiatedAt = Date.now();
            entry.endBy = entry.laneNumber % 2 === 1 ? "staff" : "caller";
            try {
              if (entry.endBy === "staff") await entry.staff.hangUp();
              else await ctx.callerHangup(entry.ccid);
            } catch (error) {
              entry.endActionError = String(error.message || error).slice(0, 160);
            }
          }
          overlapMs = earliestEndAt - allConnectedAt;
          for (const e of entries) e.overlapMs = overlapMs;

          try {
            await ctx.waitFor(
              async () => {
                const st = await readState();
                let all = true;
                for (const entry of entries) {
                  const call = callsOf(st).find((c) => c.id === entry.callId);
                  if (call) {
                    entry.call = call;
                    if (call.state === "ended") {
                      if (!entry.endedObservedAt) entry.endedObservedAt = Date.now();
                      endedCcids.add(entry.ccid);
                    } else all = false;
                  } else all = false;
                }
                return all;
              },
              { timeoutMs: APP_WAIT_MS, intervalMs: 120, label: `wave ${wave} all calls ended` },
            );
          } catch {}

          const overlapOk = ctx.check(
            overlapMs >= OVERLAP_MIN_MS,
            `wave ${wave}: all lanes connected at once for at least 15 s`,
            `overlapMs=${overlapMs}`,
          );
          if (!overlapOk) for (const e of entries) e.problems.push(`overlap ${overlapMs}ms under ${OVERLAP_MIN_MS}ms`);

          for (const entry of ordered()) {
            checkEntry(entry, !entry.endActionError, `${entry.endBy} hang up action ran`, entry.endActionError || "");
            checkEntry(entry, Boolean(entry.endedObservedAt), "call ended in the app", entry.call?.state || "");
            if (ctx.local) {
              let det = null;
              try {
                det = await ctx.fakeCallDetails(entry.ccid);
              } catch {}
              checkEntry(entry, det?.summary?.ended === true, "caller leg ended in Telnyx");
              const want = entry.endBy === "staff" ? "staff" : "caller";
              checkEntry(entry, det?.summary?.endedBy === want, `call ended by ${want}`, `endedBy=${det?.summary?.endedBy}`);
            } else {
              const notice = agentsOf(await readState()).find((a) => a.id === entry.agentId)?.softphone_notice?.code;
              if (entry.endBy === "caller") {
                checkEntry(entry, notice === "caller_hangup", "call ended by caller", `notice=${notice ?? "none"}`);
              } else {
                checkEntry(entry, notice !== "caller_hangup", "call ended by staff", `notice=${notice ?? "none"}`);
              }
            }
          }

          // 7. Wrap-up on each call, then everyone Available.
          for (const entry of ordered()) {
            if (!entry.endedObservedAt) continue;
            try {
              await entry.staff.waitForWrapUp({ timeoutMs: LIVE ? 25000 : 12000 });
              await entry.staff.finishWrapUp({
                outcome: "Resolved",
                notes: `Busy test wave ${wave} lane ${entry.laneNumber} staff ${entry.staffKey}. Fictional data only.`,
              });
            } catch (error) {
              checkEntry(entry, false, "wrap-up finished", String(error.message || error).slice(0, 140));
            }
          }
          try {
            await ctx.waitFor(
              async () => {
                const st = await readState();
                let all = true;
                for (const entry of ordered()) {
                  const call = callsOf(st).find((c) => c.id === entry.callId);
                  if (call) {
                    entry.call = call;
                    if (call.disposition === "Resolved") entry.wrapSaved = true;
                    else all = false;
                  } else all = false;
                }
                return all;
              },
              { timeoutMs: LIVE ? 40000 : 12000, intervalMs: 150, label: `wave ${wave} wrap-up saved on every call` },
            );
          } catch {}
          let afterWrapSt = await readState();
          try {
            await ctx.waitFor(
              async () => {
                afterWrapSt = await readState();
                return lanes.every((l) => agentsOf(afterWrapSt).find((a) => a.id === l.agentId)?.status === "Available");
              },
              { timeoutMs: APP_WAIT_MS, intervalMs: 200, label: `wave ${wave} staff Available after wrap-up` },
            );
          } catch {}
          for (const entry of ordered()) {
            checkEntry(entry, entry.wrapSaved === true, "wrap-up saved with disposition Resolved", `disposition=${entry.call?.disposition ?? "none"}`);
          }
          for (const lane of lanes) {
            const agent = agentsOf(afterWrapSt).find((a) => a.id === lane.agentId);
            const entry = ordered().find((e) => e.agentId === lane.agentId);
            const ok = agent?.status === "Available";
            if (entry) checkEntry(entry, ok, "Available after wrap-up", `status=${agent?.status}`);
            else ctx.check(ok, `wave ${wave} ${lane.staffKey} is Available after wrap-up`, `status=${agent?.status}`);
          }

          // 8. Sound both ways and no cross-talk for every call, plus control windows.
          await Promise.all(activeStaffs.map((s) => s.drain().catch(() => {})));
          if (ctx.local) {
            const soundRuns = await mapLimit(ordered(), 2, async (entry) => {
              try {
                const sound = await ctx.verifySound({
                  staff: entry.staff,
                  ccid: entry.ccid,
                  staffKey: entry.staffKey,
                  callerKey: entry.callerKey,
                  fromMs: soundFrom,
                  toMs: soundTo,
                  timeoutMs: 12000,
                });
                return { entry, sound };
              } catch (error) {
                return { entry, error: String(error.message || error).slice(0, 150) };
              }
            });
            for (const run of soundRuns) {
              const entry = run.entry;
              if (run.error) {
                checkEntry(entry, false, "sound both ways over the shared window", run.error);
                continue;
              }
              const sound = run.sound;
              entry.sound = {
                staffHeard: String(sound?.staffHeard?.text || "").slice(0, 200),
                callerHeard: String(sound?.callerHeard?.text || "").slice(0, 200),
              };
              const cross = checks.crossTalkProblems({
                staffHeardText: sound?.staffHeard?.text || "",
                callerHeardText: sound?.callerHeard?.text || "",
                staffKey: entry.staffKey,
                callerKey: entry.callerKey,
              });
              checkEntry(entry, cross.length === 0, "no cross-talk: own markers only", cross.join("; "));
            }
            if (muteEntry && holdEntry) {
              const muteDet = await ctx.fakeCallDetails(muteEntry.ccid);
              const muteFrames = muteDet.frames.filter((f) => f.t >= muteFrom && f.t <= muteTo);
              checkEntry(muteEntry, muteFrames.length === 0, "caller receives zero frames while Mute is on", `frames=${muteFrames.length}`);
              const clears = (muteDet.clearEvents || []).filter((e) => e.t >= controlStartAt - 100 && e.t <= muteTo);
              checkEntry(muteEntry, clears.length >= 1, "Mute sends a clear to Telnyx", `clears=${clears.length}`);
              const muteLoud = checks.playbackLoudness(muteEntry.staff.chunks, { fromMs: muteFrom, toMs: muteTo });
              checkEntry(
                muteEntry,
                checks.isAudible(muteLoud),
                "staff playback stays audible while muted (still hears the caller)",
                `maxDb=${muteLoud.maxDb}`,
              );

              const holdDet = await ctx.fakeCallDetails(holdEntry.ccid);
              const holdFrames = holdDet.frames.filter((f) => f.t >= holdFrom && f.t <= holdTo);
              checkEntry(holdEntry, holdFrames.length > 50, "caller hears hold audio while held", `frames=${holdFrames.length}`);
              const roomDuring = await ctx.relayRoom(holdEntry.callId);
              checkEntry(
                holdEntry,
                holdFramesOf(roomDuring) > holdFramesBefore + 5,
                "relay sends hold audio frames while held",
                `before=${holdFramesBefore} after=${holdFramesOf(roomDuring)}`,
              );
              const holdLoud = checks.playbackLoudness(holdEntry.staff.chunks, { fromMs: holdFrom, toMs: holdTo });
              checkEntry(
                holdEntry,
                checks.isSilent(holdLoud),
                "staff hears nothing from the caller while held",
                `maxDb=${holdLoud.maxDb}`,
              );

              for (const entry of ordered().filter((e) => e !== muteEntry && e !== holdEntry)) {
                const det = await ctx.fakeCallDetails(entry.ccid);
                const win = det.frames.filter((f) => f.t >= ctrlFrom && f.t <= ctrlTo);
                const frameLoud = checks.framesLoudness(win, { fromMs: ctrlFrom, toMs: ctrlTo });
                checkEntry(
                  entry,
                  checks.isAudible(frameLoud),
                  "caller still hears own staff while another lane is muted/held",
                  `maxDb=${frameLoud.maxDb} frames=${win.length}`,
                );
                const playLoud = checks.playbackLoudness(entry.staff.chunks, { fromMs: ctrlFrom, toMs: ctrlTo });
                checkEntry(
                  entry,
                  checks.isAudible(playLoud),
                  "staff still hears own caller while another lane is muted/held",
                  `maxDb=${playLoud.maxDb}`,
                );
              }
            }
          } else {
            await resolveLiveTranscripts(ordered(), waveStart, 30000);
            for (const entry of ordered()) {
              const staffHeard = checks.analyzePlaybackWindow(entry.staff.chunks, soundFrom, soundTo);
              const userWin = userTextInWindow(entry.liveMessages, soundFrom, soundTo);
              const userAll = (entry.liveMessages || [])
                .filter((m) => m.role === "user")
                .map((m) => m.text)
                .join(" ");
              const allText = (entry.liveMessages || []).map((m) => m.text).join(" ");
              checkEntry(entry, Boolean(entry.liveConversationId), "call has its own transcript conversation", `matched=${entry.liveMatchedBy || "none"}`);
              checkEntry(
                entry,
                checks.markerHits(userWin, config.STAFF[entry.staffKey].marker).ok,
                "caller heard own staff marker in the shared window",
                `heard=${userWin.slice(0, 90)}`,
              );
              const stats = (await ctx.relayRoom(entry.callId))?.stats;
              checkEntry(
                entry,
                stats?.browserFramesWhileMuted === 0 && stats?.browserFramesAfterMuteArrived === 0,
                "relay received no staff sound while muted",
                `while=${stats?.browserFramesWhileMuted} after=${stats?.browserFramesAfterMuteArrived}`,
              );
              const cross = checks.crossTalkProblems({
                staffHeardText: staffHeard.text,
                callerHeardText: userAll,
                staffKey: entry.staffKey,
                callerKey: entry.callerKey,
              });
              checkEntry(entry, cross.length === 0, "no cross-talk: own markers only", cross.join("; "));
              for (const other of Object.entries(config.CALLERS).filter(([k]) => k !== entry.callerKey)) {
                const hit = checks.markerHits(allText, other[1].phrase).ok;
                if (hit) checkEntry(entry, false, `transcript has no ${other[0]} phrase`, `heard=${allText.slice(0, 90)}`);
              }
            }
            if (muteEntry && holdEntry) {
              const muteUser = userTextInWindow(muteEntry.liveMessages, muteFrom, muteTo, {
                clickAtMs: controlStartAt,
                marker: config.STAFF[muteEntry.staffKey].marker,
              });
              checkEntry(
                muteEntry,
                !checks.markerHits(muteUser, config.STAFF[muteEntry.staffKey].marker).ok,
                "caller did not hear own staff marker while muted",
                `heard=${muteUser.slice(0, 90)}`,
              );
              const holdUser = userTextInWindow(holdEntry.liveMessages, holdFrom, holdTo, {
                clickAtMs: controlStartAt,
                marker: config.STAFF[holdEntry.staffKey].marker,
              });
              checkEntry(
                holdEntry,
                !checks.markerHits(holdUser, config.STAFF[holdEntry.staffKey].marker).ok,
                "caller did not hear own staff marker while held",
                `heard=${holdUser.slice(0, 90)}`,
              );
              for (const entry of ordered().filter((e) => e !== muteEntry && e !== holdEntry)) {
                const winText = userTextInWindow(entry.liveMessages, ctrlFrom, ctrlTo);
                checkEntry(
                  entry,
                  checks.markerHits(winText, config.STAFF[entry.staffKey].marker).ok,
                  "caller still hears own staff while another lane is muted/held",
                  `heard=${winText.slice(0, 90)}`,
                );
              }
            }
          }

          // 9. No lines left open for this wave.
          await Promise.all(activeStaffs.map((s) => s.drain().catch(() => {})));
          const clean = await ctx.noOpenLines({ staffs: activeStaffs });
          ctx.details[`cleanEndWave${wave}`] = clean;
          const cleanOk = ctx.check(clean.ok, `wave ${wave}: no lines left open`, clean.problems.join("; "));
          if (!cleanOk) for (const e of entries) e.problems.push("no lines left open");
          if (ctx.local) {
            for (const entry of ordered()) {
              const room = await ctx.relayRoom(entry.callId);
              entry.room = room ? { ended: room.ended === true } : null;
              checkEntry(entry, room?.ended === true, "relay room ended", `ended=${room?.ended}`);
              checkEntry(entry, (room?.browsers || []).every((b) => !b.open), "browser audio socket closed");
            }
          }
        } catch (error) {
          const message = String(error.message || error).slice(0, 400);
          ctx.check(false, `wave ${wave} aborted`, message);
          for (const lane of lanes) {
            ctx.note(`wave ${wave} ${lane.staffKey} at failure`, await lane.staff.whatHappened(waveStart).catch(() => "unknown"));
          }
          for (const lane of lanes) {
            // A person whose call never started still counts as one failed call.
            if (!entries.some((e) => e.staffKey === lane.staffKey) && lane.dialClickAt >= waveStart) {
              entries.push({ wave, staffKey: lane.staffKey, agentId: lane.agentId, laneNumber: lane.lane, type: "outgoing", problems: ["pressed Call, no call started"] });
            }
          }
          if (!entries.length) {
            throw error;
          }
          for (const entry of ordered()) {
            if (!entry.problems.includes(message)) entry.problems.push(message);
            if (entry.ccid && !entry.endedObservedAt) {
              try {
                await ctx.callerHangup(entry.ccid);
                endedCcids.add(entry.ccid);
              } catch {}
            }
          }
          // Leave nobody stuck in wrap-up, so one fault cannot fail the next group.
          await config.sleep(3000);
          for (const lane of lanes) await lane.staff.clearLeftoverWrapUp().catch(() => false);
          await config.sleep(3000);
        } finally {
          for (const entry of ordered()) {
            const line =
              `CALL wave=${wave} lane=${entry.laneNumber} type=${entry.type} staff=${entry.staffKey} ` +
              `${entry.problems.length === 0 ? "PASS" : "FAIL"} connectMs=${entry.connectMs ?? "null"} ` +
              `overlapMs=${overlapMs ?? "null"} ` +
              `problem=${entry.problems.join("; ").replace(/\s+/g, " ").slice(0, 400)}`;
            callLines.push(line);
            console.log(line);
            const endMs = entry.endedObservedAt || Date.now();
            totalMs += Math.max(0, endMs - (entry.placedAt || entry.dialClickAt || endMs));
          }
          ctx.details.callLines = callLines;
          ctx.details.lineMinutes = Math.round((totalMs / 60000) * 100) / 100;
        }
      }
    } finally {
      // Clean up only calls this test placed that are still open.
      for (const ccid of allPlacedCcids) {
        if (endedCcids.has(ccid)) continue;
        try {
          await ctx.callerHangup(ccid);
        } catch {}
      }
      if (owen) {
        try {
          await owen.setAvailability("Away");
        } catch {}
      }
      ctx.details.callLines = callLines;
      ctx.details.lineMinutes = Math.round((totalMs / 60000) * 100) / 100;
      for (const t of refusalTrackers) t.detach();
      for (const s of draftSinks.values()) {
        try {
          s.off();
        } catch {}
      }
      timesHelpers.saveTimesEvidence(ctx, recorder, {
        id: "busy",
        prefix: "busy",
        caveats: [
          `busy timings: per-lane under ${lanes.length} calls at once; names end with "${busyTag}"; notes saved timed to draft POST HTTP 200 and /api/state read-back (no on-screen saved badge).`,
        ],
        extra: {
          lanes: lanes.length,
          waves,
          busyTag,
          refusedPresses: timesHelpers.summarizeRefusals(refusalTrackers),
        },
      });
    }
  },
});
