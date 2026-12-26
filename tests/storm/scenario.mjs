// Seeded mixed storm journey: real world, seeded random actions and chance
// faults, then a 10 minute clock drain that asserts the end-state invariants.
import { openWorld, CALLERS } from "./world.mjs";

function callerControl(records, callId) {
  for (const [key, leg] of Object.entries(records ?? {})) {
    if (
      key.startsWith("leg:") &&
      leg?.work_item_id === callId &&
      leg?.leg_role === "customer"
    ) {
      return leg.call_control_id ?? null;
    }
  }
  return null;
}

export async function runStormSeed(seed, options = {}) {
  let world = null;
  let stepNo = 0;
  let middaySwitched = false;
  const actions = [];

  const checkpointStep = async () => {
    if (!world) return;
    await world.checkpoint();
  };

  const act = async (label, fn) => {
    stepNo += 1;
    actions.push(`${stepNo}. ${label}`);
    try {
      const value = await fn();
      await checkpointStep();
      return value;
    } catch (error) {
      try {
        await checkpointStep();
      } catch (checkError) {
        throw checkError;
      }
      throw error;
    }
  };

  const attempt = async (label, fn, ref = null) => {
    stepNo += 1;
    actions.push(`${stepNo}. ${label}`);
    try {
      const value = await fn();
      await checkpointStep();
      return { ok: true, value, explained: false };
    } catch (error) {
      try {
        await checkpointStep();
      } catch (checkError) {
        throw checkError;
      }
      const resolved = typeof ref === "function" ? await ref() : ref;
      const explained = Boolean(world && resolved && world.faultExplains(resolved));
      if (!explained) throw error;
      return { ok: false, error, explained: true };
    }
  };

  try {
    world = await act(`open world seed ${seed}`, () => openWorld({ seed, ...options }));
    let callerSeq = 0;
    const nextCaller = () => {
      const tail = String(1000 + ((seed * 7 + callerSeq * 13) % 4000)).padStart(4, "0");
      callerSeq += 1;
      return `+1202867${tail}`;
    };
    let personSeq = 0;
    const nextUsername = (prefix) => `${prefix}.${seed}.${(personSeq += 1)}`;

    const maybeWebhookFault = async (eventType, kinds, chance = 0.3, predicate = null) => {
      if (world.rng() >= chance) return null;
      const kind = world.pick(kinds);
      const extra = kind === "late" ? { ms: 1000 + Math.floor(world.rng() * 2500) } : {};
      const armed = await act(`arm webhook ${kind} on ${eventType}`, () =>
        world.faultWebhook(kind, {
          eventType,
          chance: 0.8,
          ...extra,
          ...(predicate ? { predicate } : {}),
        }),
      );
      return armed ? kind : null;
    };

    const controlIdsFor = async (callId, fallback = null) => {
      const ids = new Set();
      if (fallback) ids.add(fallback);
      const records = await world.read();
      for (const [key, leg] of Object.entries(records ?? {})) {
        if (
          key.startsWith("leg:") &&
          leg?.work_item_id === callId &&
          leg.call_control_id
        ) {
          ids.add(leg.call_control_id);
        }
      }
      return ids;
    };

    const matchesControls = (ids) => (event) =>
      ids.has(event?.data?.payload?.call_control_id);

    const expectSupervisionRefused = async (label, callId, supervisor, mode = "listen") => {
      const result = await act(label, () => world.supervise(mode, callId, supervisor));
      if (result?.ok !== false || result?.error !== "transfers_off") {
        throw new Error(
          `${label} was not refused with transfers off: ${JSON.stringify({
            ok: result?.ok,
            error: result?.error,
          })}`,
        );
      }
    };

    const maybeTelnyxFault = async (
      pathIncludes,
      kinds,
      chance = 0.3,
      callId = null,
    ) => {
      if (world.rng() >= chance) return null;
      const kind = world.pick(kinds);
      const armed = await act(`arm telnyx ${kind} on ${pathIncludes} for ${callId ?? "any"}`, () =>
        world.faultTelnyx(kind, {
          chance: 0.8,
          pathIncludes,
          retryAfter: "1",
          ...(callId ? { callId } : {}),
        }),
      );
      return armed ? kind : null;
    };

    const disposeIfEnded = async (callId, agentId = null) => {
      const records = await world.read();
      const call = records[`call:${callId}`];
      if (!call || call.state !== "ended" || call.disposition) return false;
      const result = await attempt(`dispose ${callId}`, () =>
        world.dispose(callId, {
          disposition: "Resolved",
          ...(agentId ?? call.agent_id ? { agentId: agentId ?? call.agent_id } : {}),
        }),
      );
      if (!result.ok && !result.explained) throw result.error;
      return true;
    };

    await act("maya ready", () => world.ready("agt_maya"));
    await act("maya available", () => world.agentOn("agt_maya"));
    const extraAgents = ["agt_luis", "agt_priya", "agt_owen"];
    const onAgents = ["agt_maya"];
    for (const agentId of extraAgents) {
      if (world.rng() < 0.6) {
        await act(`${agentId} on`, () => world.agentOn(agentId));
        onAgents.push(agentId);
      }
    }

    const calls = [];
    const callCount = 2 + Math.floor(world.rng() * 3);
    for (let index = 0; index < callCount; index += 1) {
      const from = nextCaller();
      const inbound = await act(`inbound ${index} from ${from}`, () =>
        world.inbound({ from }),
      );
      const callId = await act(`find call ${index}`, () =>
        world.callIdForControl(inbound.call_control_id),
      );
      const entry = { index, cc: inbound.call_control_id, callId, abandoned: false };
      calls.push(entry);
      if (!callId) continue;

      if (world.rng() < 0.3) {
        await act(`press invalid 9 caller ${index}`, () =>
          world.press(entry.cc, "9"),
        );
      }
      const digit = world.pick(["1", "2", "3"]);
      if (world.rng() < 0.15) {
        await act(`double press ${digit} caller ${index}`, () =>
          world.doublePress(entry.cc, digit),
        );
      } else {
        const kind = await maybeWebhookFault(
          "call.dtmf.received",
          ["lost", "twice", "late", "swapped"],
          0.35,
          matchesControls(new Set([entry.cc])),
        );
        if (kind === "swapped") {
          await act(`swapped presses caller ${index}`, async () => {
            world.fake.pressDigits(entry.cc, "9");
            world.fake.pressDigits(entry.cc, digit);
            await world.pump();
          });
        } else {
          await act(`press ${digit} caller ${index}`, () =>
            world.press(entry.cc, digit),
          );
        }
      }

      if (world.rng() < 0.18) {
        entry.abandoned = true;
        await attempt(`caller ${index} hangs up queued`, () =>
          world.callerHangup(entry.cc),
        );
      }
    }

    if (world.rng() < 0.2) {
      await act("close and reopen app on same storage", () =>
        world.faultRestart({ chance: 0.85 }),
      );
    }

    let answerGuard = 0;
    while (answerGuard < 40) {
      answerGuard += 1;
      const active = await world.activeCalls();
      if (active.length === 0) break;
      const ringing = active.filter(
        (entry) =>
          entry.call.state === "agent_ringing" &&
          entry.call.agent_id &&
          onAgents.includes(entry.call.agent_id),
      );
      if (ringing.length === 0) {
        if (
          active.some(
            (entry) =>
              ["queued", "ivr"].includes(entry.call.state) && !entry.call.callback_id,
          )
        ) {
          await act("tick queue", () => world.tick());
          continue;
        }
        break;
      }
      const target = ringing[0];
      const callId = target.key.slice("call:".length);
      const agentId = target.call.agent_id;

      let relayArmed = false;
      if (world.rng() < 0.08) {
        relayArmed = await act(`arm relay away on ${callId}`, () =>
          world.faultRelayAway({ chance: 0.8, room: callId, ms: 1500 }),
        );
      }

      const other = onAgents.find((id) => id !== agentId);
      let answered = false;
      if (other && world.rng() < 0.15) {
        const results = await act(`two answers on ${callId}`, () =>
          world.twoAnswer(callId, [agentId, other]),
        );
        const winners = results.filter((item) => item.ok);
        if (winners.length !== 1) {
          throw new Error(
            `two answers produced ${winners.length} winners: ${JSON.stringify(results)}`,
          );
        }
        const unexpected = winners[0].failures.filter(
          (failure) => failure.error !== "RELAY_CONTROL_FAILED",
        );
        if (unexpected.length > 0) {
          throw new Error(`two answers winner failed: ${JSON.stringify(unexpected)}`);
        }
        answered = true;
      } else {
        const result = await attempt(
          `answer ${callId} by ${agentId}`,
          () => world.answer(agentId, callId),
          { callId },
        );
        if (!result.ok && !result.explained) throw result.error;
        answered = result.ok;
      }

      let records = await world.read();
      let call = records[`call:${callId}`];
      if (!call) continue;
      if (["bridged", "held", "agent_answered", "customer_dialing"].includes(call.state)) {
        const wantHold = world.rng() < 0.3;
        const wantMute = world.rng() < 0.2;
        const wantUnhold = world.rng() < 0.3;
        if (wantHold) {
          await attempt(`hold ${callId}`, () => world.hold(callId), { callId });
        }
        records = await world.read();
        call = records[`call:${callId}`];
        if (call && ["bridged", "held"].includes(call.state)) {
          if (wantMute) {
            await attempt(`mute ${callId}`, () => world.mute(callId, true), { callId });
          }
          records = await world.read();
          call = records[`call:${callId}`];
          if (wantUnhold && call?.state === "held") {
            await attempt(`unhold ${callId}`, () => world.unhold(callId), { callId });
          }
        }
      }
      if (["bridged", "held"].includes(call.state) && world.rng() < 0.15) {
        await act(`restart relay room ${callId}`, () =>
          world.restartRelayRoom(callId),
        );
      }
      if (["bridged", "held"].includes(call.state) && world.rng() < 0.15) {
        const staff = await act(`sign in staff during call ${callId}`, () =>
          world.signInStaff({ staffId: call.agent_id ?? agentId, role: "agent" }),
        );
        await act(`sign out during call ${callId}`, () =>
          world.signOutSession(staff.sessionId),
        );
      }
      if (["bridged", "held"].includes(call.state) && world.rng() < 0.12) {
        const owner = call.agent_id ?? agentId;
        const supervisor = ["agt_luis", "agt_priya", "agt_owen"].find(
          (id) => id !== owner,
        );
        const existingPerson = await world.personForStaff(supervisor);
        let personId = existingPerson?.id ?? null;
        if (existingPerson) {
          if (existingPerson.role !== "supervisor") {
            await act(`role change promote supervisor ${callId}`, () =>
              world.setPersonRole(personId, "supervisor"),
            );
          }
        } else {
          personId = await act(`role change add supervisor ${callId}`, () =>
            world.addPerson({
              username: nextUsername("storm.role"),
              staffId: supervisor,
              role: "supervisor",
            }),
          );
        }
        if (!personId) throw new Error("role change person id missing");
        if (world.switches().transfers) {
          const listenResult = await attempt(
            `role change listen ${callId}`,
            () => world.supervise("listen", callId, supervisor),
            { callId },
          );
          if (!listenResult.ok && !listenResult.explained) throw listenResult.error;
        } else {
          await expectSupervisionRefused(
            `role change listen refused ${callId}`,
            callId,
            supervisor,
            "listen",
          );
        }
        const demoteResult = await attempt(
          `role change demote ${callId}`,
          () => world.setPersonRole(personId, "agent"),
          { callId },
        );
        if (!demoteResult.ok && !demoteResult.explained) throw demoteResult.error;
      }

      if (answered || ["bridged", "held"].includes(call.state)) {
        const hangupControls = await controlIdsFor(
          callId,
          calls.find((item) => item.callId === callId)?.cc ?? null,
        );
        const webhookKind = await maybeWebhookFault(
          "call.hangup",
          ["lost", "twice", "late"],
          0.3,
          matchesControls(hangupControls),
        );
        const telnyxKind = await maybeTelnyxFault(
          "/actions/hangup",
          ["500", "429", "422-90018", "noAnswer"],
          0.3,
          callId,
        );
        if (world.rng() < 0.18) {
          await act(`arm sender stop on hangup ${callId}`, () =>
            world.faultSenderStop({ callId, action: "hangup" }),
          );
        }
        const hangupResult = await attempt(
          `hangup ${callId}`,
          () => world.hangup(callId),
          { callId },
        );
        if (!hangupResult.ok && !hangupResult.explained) {
          throw hangupResult.error;
        }
        await disposeIfEnded(callId, call.agent_id ?? agentId);
      }
      if (relayArmed) {
        await act("relay recovers after 2s", async () => {
          await world.advance(2000);
          await world.pump();
        });
      }
    }

    // Cleanup anything still live before the special flow / final drain.
    for (let round = 0; round < 8; round += 1) {
      const active = (await world.activeCalls()).filter(
        ({ call }) => !(call.state === "ended" && call.disposition),
      );
      if (active.length === 0) break;
      let changed = false;
      for (const item of active) {
        const callId = item.key.slice("call:".length);
        const call = item.call;
        if (call.state === "ended") {
          const disposed = await disposeIfEnded(callId, call.agent_id ?? null);
          if (disposed) changed = true;
          continue;
        }
        const records = await world.read();
        const cc =
          calls.find((entry) => entry.callId === callId)?.cc ??
          callerControl(records, callId);
        if (["queued", "ivr", "agent_ringing", "customer_dialing"].includes(call.state)) {
          if (cc) {
            await attempt(
              `cleanup caller hangup ${callId}`,
              () => world.callerHangup(cc),
              { callId },
            );
            changed = true;
          }
          continue;
        }
        if (["bridged", "held", "agent_answered"].includes(call.state)) {
          const result = await attempt(
            `cleanup hangup ${callId}`,
            () => world.hangup(callId),
            { callId },
          );
          if (result.ok || (await disposeIfEnded(callId, call.agent_id ?? null))) {
            changed = true;
          }
        }
      }
      if (!changed) {
        await attempt("cleanup tick", () => world.tick());
      }
    }

    const callbacksBeforeSpecial = Object.entries(await world.read()).filter(
      ([key, callback]) =>
        key.startsWith("callback:") &&
        callback &&
        !["completed", "cancelled", "canceled", "done"].includes(callback.status),
    );
    for (const [, callback] of callbacksBeforeSpecial) {
      await act(`close stray callback ${callback.id}`, async () => {
        await world.submit({
          type: "callbacks:close",
          callbackId: callback.id,
          reason: "storm_cleanup",
        });
        await world.pump();
      });
    }

    // Keep one other call live under an armed fault while the special flow runs.
    for (const agentId of ["agt_maya", "agt_luis", "agt_priya"]) {
      await act(`background off ${agentId}`, () => world.agentOff(agentId));
    }
    await act("background owen ready", () => world.ready("agt_owen"));
    await act("background owen on", () => world.agentOn("agt_owen"));
    const bgInbound = await act("background inbound", () =>
      world.inbound({ from: nextCaller() }),
    );
    const bgCallId = await act("background find call", () =>
      world.callIdForControl(bgInbound.call_control_id),
    );
    if (!bgCallId) throw new Error("background call has no record");
    await act("background press 1", () => world.press(bgInbound.call_control_id, "1"));
    await act("background answer owen", () => world.answer("agt_owen", bgCallId));
    if ((await world.read())[`call:${bgCallId}`]?.state !== "bridged") {
      throw new Error("background call did not bridge");
    }

    const backgroundFault = world.pick(["telnyx", "senderStop", "relayAway"]);
    if (backgroundFault === "telnyx") {
      await act("arm background hangup 500", () =>
        world.faultTelnyx("500", { pathIncludes: "/actions/hangup", callId: bgCallId }),
      );
    } else if (backgroundFault === "senderStop") {
      await act("arm background sender stop", () =>
        world.faultSenderStop({ callId: bgCallId, action: "hangup" }),
      );
    } else {
      await act("arm background relay away", () =>
        world.faultRelayAway({ room: bgCallId, ms: 10000 }),
      );
    }

    // Close a line and lower another limit while a caller waits in the queue.
    const waitingInbound = await act("line wait inbound", () =>
      world.inbound({ from: nextCaller() }),
    );
    const waitingCallId = await act("line wait find call", () =>
      world.callIdForControl(waitingInbound.call_control_id),
    );
    await act("line wait press 1", () =>
      world.press(waitingInbound.call_control_id, "1"),
    );
    let waitCall = (await world.read())[`call:${waitingCallId}`];
    if (waitCall?.state !== "queued" || waitCall?.queue_id !== "q_intake") {
      throw new Error(`line wait call did not queue: ${waitCall?.state}`);
    }
    if (options.middaySwitch && !middaySwitched) {
      middaySwitched = true;
      const switched = await act("midday switch site and center restart", () =>
        world.switchSwitches({ transfers: true, busyLines: true }),
      );
      if (
        !switched?.site?.personLogin ||
        !switched?.site?.transfers ||
        !switched?.site?.busyLines ||
        !switched?.center?.transfers ||
        !switched?.center?.busyLines
      ) {
        throw new Error(
          `midday switch did not turn all switches on: ${JSON.stringify(switched)}`,
        );
      }
      const afterSwitch = await world.read();
      if (afterSwitch[`call:${bgCallId}`]?.state !== "bridged") {
        throw new Error(
          `background call did not survive the midday restart: ${afterSwitch[`call:${bgCallId}`]?.state}`,
        );
      }
      if (afterSwitch[`call:${waitingCallId}`]?.state !== "queued") {
        throw new Error(
          `waiting call did not survive the midday restart: ${afterSwitch[`call:${waitingCallId}`]?.state}`,
        );
      }
      const current = world.switches();
      if (!current.personLogin || !current.transfers || !current.busyLines) {
        throw new Error(`switches were not on after midday restart: ${JSON.stringify(current)}`);
      }
    }
    if (world.switches().busyLines) {
      await act("line close while waiting", () => world.closeLine("q_intake"));
      const closedInbound = await act("line closed inbound", () =>
        world.inbound({ from: nextCaller() }),
      );
      const closedCallId = await act("line closed find call", () =>
        world.callIdForControl(closedInbound.call_control_id),
      );
      await act("line closed press 1", () =>
        world.press(closedInbound.call_control_id, "1"),
      );
      let closedCall = (await world.read())[`call:${closedCallId}`];
      if (closedCall?.line_result !== "line_closed" || closedCall?.queue_id != null) {
        throw new Error(`closed line accepted a caller: ${JSON.stringify(closedCall?.line_result)}`);
      }
      if ((await world.read())[`call:${waitingCallId}`]?.state !== "queued") {
        throw new Error("closing the line dropped a waiting call");
      }
      await act("line closed caller hangup", () =>
        world.callerHangup(closedInbound.call_control_id),
      );
      await act("line reopen", () =>
        world.saveLineSettings("q_intake", { business_hours: null }),
      );
      await act("line limit lower while waiting", () =>
        world.lowerLineLimit("q_intake", 0),
      );
      const fullInbound = await act("line full inbound", () =>
        world.inbound({ from: nextCaller() }),
      );
      const fullCallId = await act("line full find call", () =>
        world.callIdForControl(fullInbound.call_control_id),
      );
      await act("line full press 1", () => world.press(fullInbound.call_control_id, "1"));
      const fullCall = (await world.read())[`call:${fullCallId}`];
      if (fullCall?.line_result !== "line_full" || fullCall?.queue_id != null) {
        throw new Error(`lowered limit accepted a caller: ${JSON.stringify(fullCall?.line_result)}`);
      }
      if ((await world.read())[`call:${waitingCallId}`]?.state !== "queued") {
        throw new Error("lowering the line limit dropped a waiting call");
      }
      await act("line full caller hangup", () =>
        world.callerHangup(fullInbound.call_control_id),
      );
      await act("line limit restore", () => world.lowerLineLimit("q_intake", null));
      await act("line waiting caller hangup", () =>
        world.callerHangup(waitingInbound.call_control_id),
      );
    } else {
      // Busy lines off keeps the live rules: closed lines and lowered limits
      // still accept callers, waiting key 4 is ignored, overflow follows
      // max_wait_seconds and the engine offers available matching agents.
      const callbacksBefore = Object.keys(await world.read()).filter((key) =>
        key.startsWith("callback:"),
      ).length;
      await act("line close while waiting live", () => world.closeLine("q_intake"));
      const closedInbound = await act("line closed inbound live", () =>
        world.inbound({ from: nextCaller() }),
      );
      const closedCallId = await act("line closed find call live", () =>
        world.callIdForControl(closedInbound.call_control_id),
      );
      await act("line closed press 1 live", () =>
        world.press(closedInbound.call_control_id, "1"),
      );
      let closedCall = (await world.read())[`call:${closedCallId}`];
      if (
        closedCall?.line_result === "line_closed" ||
        closedCall?.state !== "queued" ||
        closedCall?.queue_id !== "q_intake"
      ) {
        throw new Error(
          `closed line did not accept under live rules: ${JSON.stringify({
            state: closedCall?.state,
            queue_id: closedCall?.queue_id,
            line_result: closedCall?.line_result,
          })}`,
        );
      }
      if ((await world.read())[`call:${waitingCallId}`]?.state !== "queued") {
        throw new Error("closing the line dropped a waiting call under live rules");
      }
      await act("line closed press 4 while waiting live", () =>
        world.press(closedInbound.call_control_id, "4"),
      );
      closedCall = (await world.read())[`call:${closedCallId}`];
      if (closedCall?.state !== "queued") {
        throw new Error(`waiting key 4 changed the queued call: ${closedCall?.state}`);
      }
      const callbacksAfter = Object.keys(await world.read()).filter((key) =>
        key.startsWith("callback:"),
      ).length;
      if (callbacksAfter !== callbacksBefore) {
        throw new Error("waiting key 4 created a callback while busy lines are off");
      }
      await act("line closed caller hangup live", () =>
        world.callerHangup(closedInbound.call_control_id),
      );
      await act("line live overflow configure", () =>
        world.saveLineSettings("q_intake", {
          max_wait_seconds: 1,
          overflow_queue_id: "q_referral",
        }),
      );
      await act("line live overflow advance", async () => {
        await world.advance(2000);
        await world.tick();
      });
      const overflowed = (await world.read())[`call:${waitingCallId}`];
      if (overflowed?.queue_id !== "q_referral" || overflowed?.skill !== "referral") {
        throw new Error(
          `live overflow did not move the waiting caller: ${JSON.stringify({
            state: overflowed?.state,
            queue_id: overflowed?.queue_id,
            skill: overflowed?.skill,
          })}`,
        );
      }
      await act("line waiting caller hangup live", () =>
        world.callerHangup(waitingInbound.call_control_id),
      );
      await act("line live overflow restore", () =>
        world.saveLineSettings("q_intake", {
          business_hours: null,
          max_wait_seconds: null,
          overflow_queue_id: null,
        }),
      );
      await act("line limit lower while waiting live", () =>
        world.lowerLineLimit("q_intake", 0),
      );
      const fullInbound = await act("line full inbound live", () =>
        world.inbound({ from: nextCaller() }),
      );
      const fullCallId = await act("line full find call live", () =>
        world.callIdForControl(fullInbound.call_control_id),
      );
      await act("line full press 1 live", () =>
        world.press(fullInbound.call_control_id, "1"),
      );
      const fullCall = (await world.read())[`call:${fullCallId}`];
      if (
        fullCall?.line_result === "line_full" ||
        fullCall?.state !== "queued" ||
        fullCall?.queue_id !== "q_intake"
      ) {
        throw new Error(
          `lowered limit did not accept under live rules: ${JSON.stringify({
            state: fullCall?.state,
            queue_id: fullCall?.queue_id,
            line_result: fullCall?.line_result,
          })}`,
        );
      }
      await act("line full caller hangup live", () =>
        world.callerHangup(fullInbound.call_control_id),
      );
      await act("line limit restore live", () => world.lowerLineLimit("q_intake", null));
      await act("line live offer maya on", () => world.agentOn("agt_maya"));
      const offerInbound = await act("line live offer inbound", () =>
        world.inbound({ from: nextCaller() }),
      );
      const offerCallId = await act("line live offer find call", () =>
        world.callIdForControl(offerInbound.call_control_id),
      );
      await act("line live offer press 1", () =>
        world.press(offerInbound.call_control_id, "1"),
      );
      const offerCall = (await world.read())[`call:${offerCallId}`];
      if (
        offerCall?.state !== "agent_ringing" ||
        offerCall?.offered_agent_id !== "agt_maya" ||
        offerCall?.agent_id !== "agt_maya"
      ) {
        throw new Error(
          `live engine did not offer to the available matching agent: ${JSON.stringify({
            state: offerCall?.state,
            offered: offerCall?.offered_agent_id,
            agent: offerCall?.agent_id,
          })}`,
        );
      }
      await act("line live offer caller hangup", () =>
        world.callerHangup(offerInbound.call_control_id),
      );
      await act("line live offer maya off", () => world.agentOff("agt_maya"));
    }

    // Optional special flow for broad action coverage across seeds.
    const special = world.switches().transfers
      ? Math.floor(world.rng() * 6)
      : [0, 3, 5][Math.floor(world.rng() * 3)];
    await act("special maya on", () => world.agentOn("agt_maya"));
    if (special === 0) {
      // Supervisor listen, coach and stop, then plain hangup and plain outcome.
      for (const agentId of ["agt_luis", "agt_priya"]) {
        await act(`special off ${agentId}`, () => world.agentOff(agentId));
      }
      const inbound = await act("supervisor inbound", () =>
        world.inbound({ from: nextCaller() }),
      );
      const callId = await act("supervisor find call", () =>
        world.callIdForControl(inbound.call_control_id),
      );
      await act("supervisor press 1", () =>
        world.press(inbound.call_control_id, "1"),
      );
      await act("supervisor answer maya", () => world.answer("agt_maya", callId));
      const existingSupervisor = await world.personForStaff("agt_priya");
      let supervisorPersonId = existingSupervisor?.id ?? null;
      if (existingSupervisor) {
        if (existingSupervisor.role !== "supervisor") {
          await act("supervisor promote person", () =>
            world.setPersonRole(supervisorPersonId, "supervisor"),
          );
        }
      } else {
        supervisorPersonId = await act("supervisor add person", () =>
          world.addPerson({
            username: nextUsername("storm.supervisor"),
            staffId: "agt_priya",
            role: "supervisor",
          }),
        );
      }
      if (!supervisorPersonId) throw new Error("supervisor person id missing");
      if (world.switches().transfers) {
        await act("supervisor listen", () =>
          world.supervise("listen", callId, "agt_priya"),
        );
        await act("supervisor coach", () =>
          world.supervise("coach", callId, "agt_priya"),
        );
        await act("supervisor relay room restart", () =>
          world.restartRelayRoom(callId),
        );
        await act("supervisor role change", () =>
          world.setPersonRole(supervisorPersonId, "agent"),
        );
        const supervised = (await world.read())[`call:${callId}`];
        if (
          (supervised?.listen ?? []).includes("agt_priya") ||
          (supervised?.coach ?? []).some((item) => item?.by === "agt_priya") ||
          (supervised?.present_agents ?? []).includes("agt_priya")
        ) {
          throw new Error("role change left supervision on the call");
        }
        await act("supervisor stop", () =>
          world.supervise("stop", callId, "agt_priya"),
        );
      } else {
        await expectSupervisionRefused(
          "supervisor listen refused",
          callId,
          "agt_priya",
          "listen",
        );
        await expectSupervisionRefused(
          "supervisor coach refused",
          callId,
          "agt_priya",
          "coach",
        );
        const supervised = (await world.read())[`call:${callId}`];
        if (
          (supervised?.listen ?? []).length ||
          (supervised?.coach ?? []).length ||
          (supervised?.present_agents ?? []).length
        ) {
          throw new Error("refused supervision left listeners or coaches on the call");
        }
      }
      await act("supervisor arm sender stop", () =>
        world.faultSenderStop({ callId, action: "hangup" }),
      );
      const supervisorHang = await attempt(
        "supervisor hangup",
        () => world.hangup(callId),
        { callId },
      );
      if (!supervisorHang.ok && !supervisorHang.explained) {
        throw supervisorHang.error;
      }
      const supervisorDisposed = await attempt(
        "supervisor dispose",
        () => world.dispose(callId, { disposition: "Resolved", agentId: "agt_maya" }),
        { callId },
      );
      if (!supervisorDisposed.ok && !supervisorDisposed.explained) {
        throw supervisorDisposed.error;
      }
      await act("supervisor pump", () => world.pump());
    } else if (special === 1) {
      // Colleague transfer: Maya hands off to Luis.
      for (const agentId of ["agt_luis", "agt_priya"]) {
        await act(`special off ${agentId}`, () => world.agentOff(agentId));
      }
      const inbound = await act("colleague transfer inbound", () =>
        world.inbound({ from: nextCaller() }),
      );
      const callId = await act("colleague transfer find call", () =>
        world.callIdForControl(inbound.call_control_id),
      );
      await act("colleague transfer press 1", () =>
        world.press(inbound.call_control_id, "1"),
      );
      await act("colleague transfer answer maya", () =>
        world.answer("agt_maya", callId),
      );
      await act("colleague transfer luis on", () => world.agentOn("agt_luis"));
      await act("colleague transfer start", () =>
        world.transferStart(callId, "agt_maya", {
          kind: "agent",
          id: "agt_luis",
          label: "Luis Ortega",
        }),
      );
      let records = await world.read();
      const transferId = records[`call:${callId}`]?.transfer?.id;
      if (!transferId) throw new Error("colleague transfer has no transfer id");
      await act("colleague transfer answer luis", () =>
        world.transferAnswer(callId, "agt_luis", transferId),
      );
      await act("colleague transfer user live", () =>
        world.transferUserLive(callId, "agt_luis", transferId),
      );
      await act("colleague transfer relay room restart", () =>
        world.restartRelayRoom(callId),
      );
      records = await world.read();
      const [mayaPart, luisPart] = records[`call:${callId}`]?.parts ?? [];
      if (!mayaPart || !luisPart) throw new Error("colleague transfer parts missing");
      await act("colleague transfer hangup", () =>
        world.transferHangUp(callId, "agt_luis"),
      );
      await act("colleague transfer save maya", () =>
        world.transferSaveOutcome(callId, "agt_maya", mayaPart.id, "Resolved"),
      );
      await act("colleague transfer save luis", () =>
        world.transferSaveOutcome(callId, "agt_luis", luisPart.id, "Follow-up booked"),
      );
      await act("colleague transfer pump", () => world.pump());
    } else if (special === 2) {
      // Outside transfer: Maya transfers to an outside number.
      for (const agentId of ["agt_luis", "agt_priya"]) {
        await act(`special off ${agentId}`, () => world.agentOff(agentId));
      }
      const inbound = await act("outside transfer inbound", () =>
        world.inbound({ from: nextCaller() }),
      );
      const callId = await act("outside transfer find call", () =>
        world.callIdForControl(inbound.call_control_id),
      );
      await act("outside transfer press 1", () =>
        world.press(inbound.call_control_id, "1"),
      );
      await act("outside transfer answer maya", () =>
        world.answer("agt_maya", callId),
      );
      await act("outside transfer start", () =>
        world.transferStart(callId, "agt_maya", {
          kind: "outside",
          id: "+12127654321",
          label: "Dr. Outside",
        }),
      );
      let records = await world.read();
      let call = records[`call:${callId}`];
      const legId = call?.transfer?.outside_leg_id;
      const leg = legId ? records[`leg:${legId}`] : null;
      if (!leg?.call_control_id) throw new Error("outside transfer leg missing");
      await act("outside transfer answer fake", async () => {
        world.fake.simulateAnswer(leg.call_control_id);
        await world.pump();
      });
      await act("outside transfer sound", () =>
        world.relayEventPumped("outside_sound", callId, {}),
      );
      records = await world.read();
      call = records[`call:${callId}`];
      await act("outside transfer user live", () =>
        world.transferUserLive(callId, "@outside", call.transfer.id),
      );
      records = await world.read();
      const partId = records[`call:${callId}`]?.parts?.[0]?.id;
      if (!partId) throw new Error("outside transfer part missing");
      await act("outside transfer caller hangup", () =>
        world.callerHangup(inbound.call_control_id),
      );
      await act("outside transfer save outcome", () =>
        world.transferSaveOutcome(callId, "agt_maya", partId, "Follow up"),
      );
      await act("outside transfer pump", () => world.pump());
    } else if (special === 3) {
      // Menu 4 callback: saved, claimed, answered and completed.
      const inbound = await act("callback inbound", () =>
        world.inbound({ from: CALLERS[1] }),
      );
      await act("callback press 4", () => world.press(inbound.call_control_id, "4"));
      let records = await world.read();
      const pendingCallbackKey =
        Object.entries(records).find(
          ([key, callback]) =>
            key.startsWith("callback:") && callback?.status === "pending",
        )?.[0] ?? null;
      if (!pendingCallbackKey) throw new Error("callback record missing");
      const callbackId = pendingCallbackKey.slice("callback:".length);
      const requestCallId = await act("callback find request call", () =>
        world.callIdForControl(inbound.call_control_id),
      );
      if (world.switches().busyLines) {
        const confirm = world.relay.lastFor(requestCallId)?.body;
        if (!confirm?.say?.includes("callback_confirm")) {
          throw new Error("callback confirmation was not played");
        }
        await act("callback say done", () =>
          world.relayEventPumped("say_done", requestCallId, {
            say_id: confirm.say_id,
            reason: "ended",
            clips: confirm.say,
          }),
        );
      } else {
        const spoke = world.sentCommands().find(
          (entry) =>
            entry.kind === "telnyx" &&
            entry.action === "speak" &&
            entry.callControlId === inbound.call_control_id &&
            /callback request/i.test(String(entry.body?.payload ?? "")),
        );
        if (!spoke) {
          throw new Error("callback confirmation was not spoken under live rules");
        }
      }
      await act("callback maya ready", () => world.agentOn("agt_maya"));
      await act("callback claim", () => world.callbackClaim(callbackId, "agt_maya"));
      const callbackEntry = (await world.activeCalls()).find(
        ({ call }) => call.callback_id === callbackId && call.state !== "ended",
      );
      if (!callbackEntry) throw new Error("callback call not active");
      const callbackCallId = callbackEntry.key.slice("call:".length);
      await act("callback answer fake", () => world.answerFake(CALLERS[1]));
      await act("callback connected", () =>
        world.relayEventPumped("telnyx_connected", callbackCallId, {}),
      );
      const telnyxKind = await maybeTelnyxFault(
        "/actions/hangup",
        ["500", "429", "422-90018", "noAnswer"],
        0.25,
        callbackCallId,
      );
      if (world.rng() < 0.5) {
        await act("callback arm sender stop", () =>
          world.faultSenderStop({ callId: callbackCallId, action: "hangup" }),
        );
      }
      const callbackControls = await controlIdsFor(callbackCallId);
      const webhookKind = await maybeWebhookFault(
        "call.hangup",
        ["lost", "twice", "late"],
        0.25,
        matchesControls(callbackControls),
      );
      const hang = await attempt(
        "callback hangup",
        () => world.hangup(callbackCallId),
        { callId: callbackCallId },
      );
      if (!hang.ok && !hang.explained) throw hang.error;
      const disposed = await attempt(
        "callback dispose",
        () => world.dispose(callbackCallId, { disposition: "Resolved" }),
        { callId: callbackCallId },
      );
      if (!disposed.ok && !disposed.explained) throw disposed.error;
    } else if (special === 4) {
      // Bring in Luis, then he leaves with a preset.
      for (const agentId of ["agt_luis", "agt_priya"]) {
        await act(`special off ${agentId}`, () => world.agentOff(agentId));
      }
      const inbound = await act("bring-in inbound", () =>
        world.inbound({ from: nextCaller() }),
      );
      const callId = await act("bring-in find call", () =>
        world.callIdForControl(inbound.call_control_id),
      );
      await act("bring-in press 1", () => world.press(inbound.call_control_id, "1"));
      await act("bring-in answer maya", () => world.answer("agt_maya", callId));
      await act("bring-in luis on", () => world.agentOn("agt_luis"));
      await act("bring-in start", () =>
        world.transferBringIn(callId, "agt_maya", "agt_luis"),
      );
      let records = await world.read();
      const transferId = records[`call:${callId}`]?.transfer?.id;
      if (!transferId) throw new Error("bring-in transfer id missing");
      await act("bring-in answer luis", () =>
        world.transferAnswer(callId, "agt_luis", transferId),
      );
      await act("bring-in user live", () =>
        world.transferUserLive(callId, "agt_luis", transferId),
      );
      await act("bring-in leave", () => world.transferLeave(callId, "agt_luis"));
      records = await world.read();
      const parts = records[`call:${callId}`]?.parts ?? [];
      if (parts.length < 2) throw new Error("bring-in parts missing");
      await act("bring-in save luis", () =>
        world.transferSaveOutcome(callId, "agt_luis", parts[1].id, "Resolved"),
      );
      await act("bring-in hangup", () => world.transferHangUp(callId, "agt_maya"));
      await act("bring-in save maya", () =>
        world.transferSaveOutcome(callId, "agt_maya", parts[0].id, "Resolved"),
      );
      await act("bring-in pump", () => world.pump());
    } else if (special === 5) {
      // Adding and removing a person frees their call back to the queue.
      for (const agentId of ["agt_maya", "agt_priya"]) {
        await act(`special off ${agentId}`, () => world.agentOff(agentId));
      }
      await act("removal luis on", () => world.agentOn("agt_luis"));
      const inbound = await act("removal inbound", () =>
        world.inbound({ from: nextCaller() }),
      );
      const callId = await act("removal find call", () =>
        world.callIdForControl(inbound.call_control_id),
      );
      await act("removal press 1", () => world.press(inbound.call_control_id, "1"));
      await act("removal answer luis", () => world.answer("agt_luis", callId));
      const existingLuis = await world.personForStaff("agt_luis");
      const personId =
        existingLuis?.id ??
        (await act("removal add person", () =>
          world.addPerson({ username: `luis.${seed}`, staffId: "agt_luis" }),
        ));
      if (!personId) throw new Error("person id missing");
      const removed = await act("removal remove person", () => world.removePerson(personId));
      const records = await world.read();
      if (records[`call:${callId}`]?.state !== "queued") {
        const outcome = removed?.result ?? removed ?? {};
        throw new Error(
          `removal did not requeue call: ${records[`call:${callId}`]?.state} ` +
            `removed=${JSON.stringify({
              ok: outcome.ok,
              error: outcome.error,
              denied: outcome.denied,
              reason: outcome.reason,
            })}`,
        );
      }
      await act("removal maya on", () => world.agentOn("agt_maya"));
      await act("removal answer maya", () => world.answer("agt_maya", callId));
      await act("removal hangup", () => world.hangup(callId));
      await act("removal dispose", () =>
        world.dispose(callId, { disposition: "Resolved", agentId: "agt_maya" }),
      );
      await act("removal pump", () => world.pump());
    }

    if (backgroundFault === "relayAway") {
      const bgHold = await attempt(
        "background faulted hold",
        () => world.hold(bgCallId),
        { callId: bgCallId },
      );
      if (!bgHold.ok && !bgHold.explained) throw bgHold.error;
      await act("background relay recovers", async () => {
        await world.advance(10000);
        await world.pump();
      });
      await act("background hangup after recovery", () => world.hangup(bgCallId));
    } else {
      const bgHang = await attempt(
        "background faulted hangup",
        () => world.hangup(bgCallId),
        { callId: bgCallId },
      );
      if (!bgHang.ok && !bgHang.explained) throw bgHang.error;
      await act("background settle retry", () => world.pump());
    }
    const bgDisposed = await attempt(
      "background dispose",
      () => world.dispose(bgCallId, { disposition: "Resolved", agentId: "agt_owen" }),
      { callId: bgCallId },
    );
    if (!bgDisposed.ok && !bgDisposed.explained) throw bgDisposed.error;
    await act("background pump", () => world.pump());

    const result = await act("10 minute clock drain and invariants", () =>
      world.drainAndCheck({ minutes: 10 }),
    );
    return { ...result, storm: world.stormCounts() };
  } catch (error) {
    if (error && error.__stormEnriched) throw error;
    const lastTen = actions.slice(-10).map((line) => `  ${line}`).join("\n");
    const wrapped = new Error(
      `storm seed ${seed} failed at step ${stepNo}: ${actions.at(-1) ?? "setup"}\n` +
        `${error?.message ?? String(error)}\n` +
        `last ${Math.min(actions.length, 10)} actions:\n${lastTen}` +
        (process.env.STORM_DUMP === "1"
          ? `\nall actions:\n${actions.map((line) => `  ${line}`).join("\n")}`
          : ""),
      { cause: error },
    );
    wrapped.__stormEnriched = true;
    throw wrapped;
  } finally {
    if (world) {
      try {
        await world.close();
      } catch {
        // Keep the original scenario failure if cleanup also fails.
      }
    }
  }
}
