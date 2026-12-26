// Incoming-call ringer logic (pure). The browser plays a local <audio> alert
// only; it never carries call audio and never asks for the microphone.

export const RINGTONES = [
  { id: "classic", label: "Desk phone", src: "/sounds/ring-classic.wav" },
  { id: "chime", label: "Soft bell", src: "/sounds/ring-chime.wav" },
];

export const DEFAULT_RINGER_SETTINGS = {
  volume: 0.8,
  muted: false,
  ringtone: "classic",
  notifications: false,
};

export const RINGER_LEASE_MS = 2500;
export const RINGER_MAX_MS = 5 * 60 * 1000;
export const RINGER_POLL_MS = 700;
export const RINGER_TEST_MS = 2000;

export function ringtoneFor(id) {
  return RINGTONES.find((item) => item.id === id) || RINGTONES[0];
}

export function sanitizeRingerSettings(input = {}) {
  const rawVolume = Number(input?.volume);
  const volume = Number.isFinite(rawVolume)
    ? Math.max(0, Math.min(1, rawVolume))
    : DEFAULT_RINGER_SETTINGS.volume;
  return {
    volume,
    muted: input?.muted === true,
    ringtone: RINGTONES.some((item) => item.id === input?.ringtone)
      ? input.ringtone
      : DEFAULT_RINGER_SETTINGS.ringtone,
    notifications: input?.notifications === true,
  };
}

export function settingsKey(agentId) {
  return `aie.ringer.settings.${agentId || "default"}`;
}

export function enabledKey(agentId) {
  return `aie.ringer.enabled.${agentId || "default"}`;
}

export function leaderKey(agentId) {
  return `aie.ringer.leader.${agentId || "default"}`;
}

export function readRingerSettings(agentId, storage) {
  try {
    const raw = storage?.getItem?.(settingsKey(agentId));
    if (!raw) return { ...DEFAULT_RINGER_SETTINGS };
    return sanitizeRingerSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_RINGER_SETTINGS };
  }
}

export function writeRingerSettings(agentId, patch, storage) {
  const current = readRingerSettings(agentId, storage);
  const next = sanitizeRingerSettings({ ...current, ...(patch || {}) });
  try {
    storage?.setItem?.(settingsKey(agentId), JSON.stringify(next));
  } catch {
    // Private browsing or full storage: keep the in-memory settings.
  }
  return next;
}

export function readRingerEnabled(agentId, storage) {
  try {
    return storage?.getItem?.(enabledKey(agentId)) === "1";
  } catch {
    return false;
  }
}

export function writeRingerEnabled(agentId, enabled, storage) {
  try {
    if (enabled) storage?.setItem?.(enabledKey(agentId), "1");
    else storage?.removeItem?.(enabledKey(agentId));
  } catch {
    // Ignore storage failures.
  }
}

// A queued call rings only for the single agent it is offered to. Stale data,
// a lost session, being offline, an active call or pending wrap-up all stop it.
export function ringOfferFor({ snapshot, agentId, stale = false, denied = false, online = true } = {}) {
  if (stale || denied || online === false || !snapshot || !agentId) return null;
  const agents = snapshot.agents || [];
  const agent = agents.find((item) => item.id === agentId);
  if (!agent) return null;
  const calls = snapshot.calls || [];
  // A softphone incoming offer rings as agent_ringing with the browser staff
  // leg assigned to this person. It is the offer, not an active call. Legacy
  // staff-phone offers stay queued and do not carry staff_audio "browser".
  const browserOffer = (call) =>
    call.state === "agent_ringing" &&
    call.staff_audio === "browser" &&
    call.agent_id === agentId;
  const busy = calls.some(
    (call) =>
      call.agent_id === agentId &&
      !["ended", "transferred"].includes(call.state) &&
      !browserOffer(call),
  );
  if (busy) return null;
  const wrapping = calls.some(
    (call) =>
      call.agent_id === agentId &&
      ["ended", "transferred"].includes(call.state) &&
      !call.disposition &&
      (call.state === "transferred" || Boolean(call.connected_at)),
  );
  if (wrapping) return null;
  return (
    calls.find(browserOffer) ||
    calls.find(
      (call) =>
        call.state === "queued" &&
        call.offered_agent_id === agentId &&
        !call.agent_id,
    ) ||
    null
  );
}

// When the current ring started. A browser offer rings from the moment the
// offer was made (last_offered_at), so a long wait in line never silences a
// fresh offer. The old staff-phone path keeps timing from queue_entered_at.
export function ringStartedAt(offer) {
  if (!offer) return NaN;
  if (offer.state === "agent_ringing" && offer.staff_audio === "browser") {
    return Date.parse(offer.last_offered_at || offer.queue_entered_at || offer.created_at || "");
  }
  return Date.parse(offer.queue_entered_at || offer.created_at || "");
}

export function isRingTimedOut(startedAt, now = Date.now(), maxMs = RINGER_MAX_MS) {
  return Number.isFinite(startedAt) && now - startedAt >= maxMs;
}

// Desktop notifications show the queue only — never caller name or number.
export function notificationPayload(offer, queueName) {
  const queue = String(queueName ?? "").trim();
  return {
    title: "Incoming call",
    body: queue
      ? `A caller is waiting in ${queue}.`
      : "A caller is waiting in the queue.",
    tag: `aie-offer-${offer?.id || "unknown"}`,
  };
}

// Multiple tabs: one tab owns the ring lease for this offer. The others keep
// the visual banner but do not play sound. A crashed tab's lease expires.
export function readRingLease(agentId, storage) {
  try {
    const raw = storage?.getItem?.(leaderKey(agentId));
    if (!raw) return null;
    const lease = JSON.parse(raw);
    if (!lease || typeof lease.tabId !== "string") return null;
    return lease;
  } catch {
    return null;
  }
}

export function writeRingLease(agentId, lease, storage) {
  try {
    storage?.setItem?.(leaderKey(agentId), JSON.stringify(lease));
  } catch {
    // Ignore storage failures.
  }
}

export function clearRingLease(agentId, storage) {
  try {
    storage?.removeItem?.(leaderKey(agentId));
  } catch {
    // Ignore storage failures.
  }
}

export function tryClaimRing({
  agentId,
  offerId,
  tabId,
  now = Date.now(),
  storage,
  leaseMs = RINGER_LEASE_MS,
}) {
  const current = readRingLease(agentId, storage);
  if (
    current &&
    current.offerId === offerId &&
    current.tabId !== tabId &&
    current.expiresAt > now
  ) {
    return false;
  }
  writeRingLease(
    agentId,
    { tabId, offerId, agentId: agentId || "default", expiresAt: now + leaseMs, at: now },
    storage,
  );
  return true;
}

export function leaseBelongsTo({ agentId, offerId, tabId, storage }) {
  const lease = readRingLease(agentId, storage);
  return Boolean(lease && lease.offerId === offerId && lease.tabId === tabId);
}

export function leaseHeldByOther({ agentId, offerId, tabId, now = Date.now(), storage }) {
  const lease = readRingLease(agentId, storage);
  return Boolean(
    lease &&
      lease.offerId === offerId &&
      lease.tabId !== tabId &&
      lease.expiresAt > now,
  );
}

export function renewRingLease({
  agentId,
  offerId,
  tabId,
  now = Date.now(),
  storage,
  leaseMs = RINGER_LEASE_MS,
}) {
  writeRingLease(
    agentId,
    { tabId, offerId, agentId: agentId || "default", expiresAt: now + leaseMs, at: now },
    storage,
  );
}

export function releaseRingLease({ agentId, offerId, tabId, storage }) {
  const lease = readRingLease(agentId, storage);
  if (!lease) return;
  if (lease.offerId === offerId && lease.tabId === tabId) {
    clearRingLease(agentId, storage);
  }
}
