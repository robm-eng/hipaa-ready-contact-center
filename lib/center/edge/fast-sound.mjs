// Fast sound delivery shared by the hosted Edge function and the local
// stand-in: relay_control rows made by one turn go straight to their call room
// while the general sender still owns the durable send and retries.
import { tellActor, waitActor } from "./actor-calls.mjs";

export const SOUND_WAIT_MS = 150;
export const SOUND_CONTROL_WAIT_MS = 300;

// Answer must not wait for sound delivery before answering the page. The
// room is told at once and the sender's saved row stays the safety net.
export function answerSoundEvent(event) {
  return Boolean(
    event &&
      typeof event === "object" &&
      !Array.isArray(event) &&
      event.type === "call.answerQueued",
  );
}

function commandRecord(records, rawId) {
  const id = String(rawId ?? "");
  if (!id) return null;
  const key = id.startsWith("cmd:") ? id : `cmd:${id}`;
  return records?.[key] ?? null;
}

export function soundRows(records, commandIds = []) {
  const out = [];
  for (const rawId of commandIds ?? []) {
    const row = commandRecord(records, rawId);
    if (!row || row.kind !== "relay_control") continue;
    const room = row.callId;
    if (room === null || room === undefined || room === "") continue;
    const body = row.body && typeof row.body === "object" && !Array.isArray(row.body) ? row.body : null;
    if (!body) continue;
    out.push({
      room: String(room),
      body,
      v: row.v ?? body.v ?? null,
      id: row.id ?? (id.startsWith("cmd:") ? id.slice(4) : id),
      control: typeof row.control === "string" && row.control ? row.control : null,
      callId: row.callId ?? room,
    });
  }
  return out;
}

// A room answers { status, body }. A repeated v is ignored by the room but
// still answers ok:true, which counts as accepted here.
export function acceptedSoundReply(result) {
  if (!result || typeof result !== "object") return false;
  if (Number(result.status) < 200 || Number(result.status) >= 300) return false;
  const body = result.body;
  if (body && typeof body === "object" && body.ok === false) return false;
  return true;
}

// Tells every room about its sound row without waiting for an answer. Errors
// are swallowed; the sender still owns the saved row and retries it.
export function tellSound(rooms, sound = []) {
  const items = Array.isArray(sound) ? sound : [];
  let told = 0;
  for (const item of items) {
    if (!item || typeof item !== "object" || !item.body) continue;
    const sent = tellActor({
      from: "front",
      to: "room",
      binding: rooms,
      name: item.room,
      method: "applyControl",
      args: [item.body],
    });
    if (sent) told += 1;
  }
  return told;
}

// Delivers all sound rows side by side. Resolves when every room answered or
// after waitMs, whichever comes first; a slow or failing room never blocks a
// reply longer than waitMs, and the general sender still has the rows.
export async function deliverSound(
  rooms,
  sound = [],
  waitMs = SOUND_WAIT_MS,
  { from = "front" } = {},
) {
  const items = Array.isArray(sound) ? sound : [];
  const summary = {
    total: items.length,
    accepted: 0,
    failed: 0,
    pending: 0,
    timedOut: false,
    acceptedItems: [],
    pendingItems: [],
  };
  if (items.length === 0) return { ...summary, ok: true };
  const waitsForControl = items.some((item) => item && item.control);
  const requestedWait = Math.max(0, Number(waitMs) || 0);
  const wait = waitsForControl
    ? Math.max(requestedWait, SOUND_CONTROL_WAIT_MS)
    : requestedWait;

  const settled = new Array(items.length).fill(false);
  const accepted = new Array(items.length).fill(false);
  let done = 0;
  const deliveries = items.map(async (item, index) => {
    try {
      const reply = await waitActor({
        from,
        to: "room",
        binding: rooms,
        name: item.room,
        method: "applyControl",
        args: [item.body],
      });
      accepted[index] = acceptedSoundReply(reply);
    } catch {
      accepted[index] = false;
    } finally {
      settled[index] = true;
      done += 1;
    }
  });

  let timer = null;
  const all = Promise.all(deliveries).then(() => true);
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), wait);
  });
  const finished = await Promise.race([all, timeout]);
  if (timer !== null) clearTimeout(timer);

  for (let index = 0; index < items.length; index += 1) {
    if (!settled[index]) {
      summary.pending += 1;
      summary.pendingItems.push(items[index]);
    } else if (accepted[index]) {
      summary.accepted += 1;
      summary.acceptedItems.push(items[index]);
    } else {
      summary.failed += 1;
    }
  }
  summary.timedOut = !finished;
  summary.ok = summary.accepted + summary.pending === summary.total;
  return summary;
}
