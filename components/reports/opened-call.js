"use client";
import { useEffect, useState } from "react";

// The finished-calls list holds the newest 100 calls; a call opened from a
// report can be older, so fetch that one call and its legs on its own.
export function useOpenedCall(callId, calls = []) {
  const listed = Boolean(callId && calls.some((call) => call.id === callId));
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState({ callId: "", status: "idle" });

  useEffect(() => {
    if (!callId || listed) return;
    let cancelled = false;
    setState({ callId, status: "loading" });
    fetch(`/api/calls/${encodeURIComponent(callId)}`, { cache: "no-store" })
      .then(async (response) => {
        if (response.status === 404) return { missing: true };
        if (!response.ok) throw new Error("Call request failed");
        return response.json();
      })
      .then((payload) => {
        if (cancelled) return;
        if (payload?.missing || !payload?.call) {
          setState({ callId, status: "missing" });
          return;
        }
        setState({
          callId,
          status: "ready",
          call: payload.call,
          legs: Array.isArray(payload.legs) ? payload.legs : [],
        });
      })
      .catch(() => {
        if (!cancelled) setState({ callId, status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [callId, listed, attempt]);

  if (!callId) return { status: "idle" };
  if (listed) return { status: "in-list" };
  if (state.callId !== callId) return { status: "loading" };
  return { ...state, retry: () => setAttempt((n) => n + 1) };
}
