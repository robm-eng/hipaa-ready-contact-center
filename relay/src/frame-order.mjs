// Order Telnyx media frames by their stream frame number, per track.
// Source: Telnyx media-streaming docs "Frame numbering" and "Reconnects":
// - chunk counts media frames (one counter for both tracks); gaps mean media
//   was lost, so a jump is accepted at once with no buffering or waiting.
// - sequence_number counts frames Telnyx sends; used only when chunk is absent.
// - Reconnects start with a new connected/start; counters may continue or
//   begin again. A new start resets every track.
// A frame whose number was already played or is older than the last one is
// dropped. Un-numbered frames pass straight through.
const HALF_RANGE = 0x8000;
const MAX16 = 0xffff;

function isNewer(number, last) {
  if (last === null) return true;
  if (number === last) return false;
  // 16-bit counters wrap, e.g. 65535 -> 0; compare within half the range.
  if (last >= 0 && last <= MAX16 && number >= 0 && number <= MAX16) {
    const delta = (number - last + 0x10000) % 0x10000;
    return delta > 0 && delta < HALF_RANGE;
  }
  return number > last;
}

export function createFrameOrder() {
  const lastByTrack = new Map();
  function trackKey(track) {
    return track === null || track === undefined || track === "" ? "default" : String(track);
  }
  return {
    accept(track, rawNumber) {
      const key = trackKey(track);
      if (rawNumber === null || rawNumber === undefined || rawNumber === "") return true;
      const number = Number(rawNumber);
      if (!Number.isFinite(number)) return true;
      const last = lastByTrack.has(key) ? lastByTrack.get(key) : null;
      if (!isNewer(number, last)) return false;
      lastByTrack.set(key, number);
      return true;
    },
    last(track) {
      const key = trackKey(track);
      return lastByTrack.has(key) ? lastByTrack.get(key) : null;
    },
    reset() {
      lastByTrack.clear();
    },
  };
}
