export function summarizeTelnyxCall(payload) {
  const data = payload?.data ?? payload ?? {};
  return {
    id: String(data.call_control_id || ""),
    alive: Boolean(data.is_alive),
    state: String(data.state || data.call_state || ""),
    duration: Number.isFinite(Number(data.call_duration)) ? Number(data.call_duration) : 0,
    hangupCause: String(data.hangup_cause || ""),
    hangupSource: String(data.hangup_source || ""),
  };
}

export function explainCall(summary) {
  if (!summary) return "Telnyx did not return a call record.";
  if (summary.alive) return "Telnyx still has this call up.";
  const cause = summary.hangupCause;
  if (summary.duration > 0 && (cause === "normal_clearing" || cause === "")) {
    return "The call was answered, then it ended.";
  }
  if (cause === "no_answer" || cause === "timeout" || cause === "originator_cancel") {
    return "Telnyx placed the call, and the staff phone did not answer.";
  }
  if (cause === "user_busy") return "The staff phone was busy, so the call did not connect.";
  if (cause === "call_rejected") return "The staff phone rejected the call.";
  if (cause) return `The call ended before a conversation. Telnyx cause: ${cause}.`;
  return "Telnyx accepted the call. The record does not show a conversation.";
}
