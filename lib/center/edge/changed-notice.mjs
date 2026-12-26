// Center -> Room "changed" tell. The page sockets live in small relay staff
// rooms; a notice carries no caller data and is never awaited. Missing rooms
// and missing bindings are silent no-ops (the 2.5 s poll is the safety net).
import { tellActor } from "./actor-calls.mjs";
import { staffRoomId } from "../../softphone.mjs";

export function tellChangedStaff(binding, change) {
  const staff = Array.isArray(change?.staff) ? change.staff : [];
  const sent = [];
  for (const raw of staff) {
    let room;
    try {
      room = staffRoomId(raw);
    } catch {
      continue;
    }
    if (sent.includes(room)) continue;
    sent.push(room);
    tellActor({
      from: "center",
      to: "room",
      binding,
      name: room,
      method: "notifyChanged",
    });
  }
  return sent;
}
