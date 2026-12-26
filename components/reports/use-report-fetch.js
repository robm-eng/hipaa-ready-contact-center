"use client";
import { useEffect, useRef, useState } from "react";
import { createLatest } from "./view.mjs";

// One request hook for the summary and the calls list: keeps the last ready
// answer for its URL, and only the newest request may write the state.
export function useReportFetch(url, active = true) {
  const [state, setState] = useState({ status: "idle", data: null, url: "" });
  const [attempt, setAttempt] = useState(0);
  const tokenRef = useRef(null);
  if (!tokenRef.current) tokenRef.current = createLatest();
  const forceRef = useRef(false);

  useEffect(() => {
    if (!active || !url) {
      tokenRef.current.begin();
      return;
    }
    const force = forceRef.current;
    forceRef.current = false;
    if (!force && state.status === "ready" && state.url === url) return;
    const token = tokenRef.current.begin();
    let cancelled = false;
    setState({ status: "loading", data: null, url });
    fetch(url, { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) {
          const error = new Error("Report request failed");
          error.status = response.status;
          throw error;
        }
        return response.json();
      })
      .then((payload) => {
        if (cancelled || !tokenRef.current.isCurrent(token)) return;
        setState({ status: "ready", data: payload, url });
      })
      .catch((error) => {
        if (cancelled || !tokenRef.current.isCurrent(token)) return;
        setState({
          status:
            error?.status === 403 || error?.status === 401
              ? "forbidden"
              : "error",
          data: null,
          url,
        });
      });
    return () => {
      cancelled = true;
    };
  }, [url, active, attempt]);

  function retry() {
    forceRef.current = true;
    setState({ status: "loading", data: null, url });
    setAttempt((n) => n + 1);
  }

  const visible =
    active && url && !(state.status === "ready" && state.url === url)
      ? { status: state.url === url ? state.status : "loading", data: null }
      : state;
  return { ...visible, retry };
}
