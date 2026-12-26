"use client";
import { useState, useEffect, useRef } from "react";
import { useDesk, request } from "./useDesk";
import {
  desk,
  hangupNotice,
  possiblyOpenCalls,
  savedAgentId,
  AGENT_STORAGE_KEY,
  showPhoneOffNotice,
  shouldJoinPhoneCall,
  visibleText,
} from "./model.mjs";
import { shortcutAction } from "../../lib/shortcuts.mjs";
import {
  markReloadedVersion,
  pageVersionMark,
  safeToAutoReload,
} from "../../lib/page-version.mjs";
import { HANGUP_POSSIBLY_OPEN_MESSAGE } from "../../lib/refusal-messages.mjs";
import {
  canUseButton,
  canSeeView,
  firstPage,
  pagePermissions,
  signedInIdentity,
} from "../../lib/access.mjs";
import {
  fetchFinishedScope,
  mergeSnapshotWithFinished,
} from "../../lib/ui-state.mjs";
import { setupSectionsFor } from "./setup-sections.mjs";
import CallBar from "./CallBar";
import SupervisionBar from "../supervision/SupervisionBar";
import { barView } from "../supervision/wire.mjs";
import StaffNote from "../supervision/StaffNote";
import { PageHead } from "./Kit";
import { RingerAudio, RingerNotice, RingerPanel, useRinger } from "./Ringer";
import Work, { Worklist } from "./Work";
import Operations from "./Operations";
import Settings from "./Settings";
import Extras from "./Extras";
import Reports from "../reports/Reports";
import { useSoftphone } from "./SoftphoneHook";
import { useScrollFade } from "./scroll-fade.mjs";
import { startStaffNotice } from "../../lib/softphone-client/staff-notice.mjs";
import { SoftphoneStatus, SoftphonePanel } from "./Softphone";
import StatusNotice from "./StatusNotice";
import SessionNotice from "../access/SessionNotice";
import OwnPassword from "../access/OwnPassword";
import FinishingWorkspace from "../access/FinishingWorkspace";
import TransferScreen from "../transfers/TransferScreen";
import { buildRecord } from "../transfers/record.mjs";
import { errorText } from "../transfers/events.mjs";
import {
  needsTransferScreen,
  pickTransferCall,
  transferPhoneCall,
  transferRecordInput,
  transferRouteAction,
  transferWork,
} from "../transfers/wire.mjs";
import CallbackOfferCard from "../lines/CallbackOfferCard";
import CallbackNotice from "../lines/CallbackNotice";
import { LINE_EVENTS } from "../lines/events.mjs";
import { callbackNoticeForCall, callbackOfferView, linesStateFrom } from "../lines/view.mjs";
import "./ui.css";
import "./workspace.css";
import "../lines/lines.css";
import "../transfers/transfers.css";

const views = {
  work: "My work",
  operations: "Supervisor",
  history: "History",
  reports: "Reports",
  setup: "Setup",
  privacy: "Privacy",
};
const extra =
  process.env.NEXT_PUBLIC_EVAL_EXTRAS === "1"
    ? {
        fax: "Fax inbox",
        clinician: "Clinician",
        patient: "Patient texts",
        numbers: "Numbers",
      }
    : {};
const navIcons = {
  work: "M4 14v-2a8 8 0 0116 0v2M4 14h3v5H5a1 1 0 01-1-1v-4zm16 0h-3v5h2a1 1 0 001-1v-4z",
  operations: "M3 5h18v11H3zM8 20h8M12 16v4",
  history: "M12 3a9 9 0 100 18 9 9 0 000-18zM12 7v5l3 2",
  reports: "M4 20h16M7 20v-6M12 20V5M17 20v-9",
  setup:
    "M4 8h7M15 8h5M4 16h3M11 16h9M13 6a2 2 0 100 4 2 2 0 000-4zM9 14a2 2 0 100 4 2 2 0 000-4z",
  privacy: "M12 3l7 3v5c0 5-3.5 8-7 10-3.5-2-7-5-7-10V6z",
  fax: "M6 9V4h12v5M6 18H4V9h16v9h-2M8 14h8v6H8z",
  clinician: "M12 4a3 3 0 100 6 3 3 0 000-6zM5 20a7 7 0 0114 0",
  patient: "M4 5h16v11H9l-5 4zM8 9h8M8 12h5",
  numbers: "M5 9h14M5 15h14M9 4v16M15 4v16",
};
function NavIcon({ name }) {
  const d = navIcons[name];
  if (!d) return null;
  return (
    <svg
      aria-hidden="true"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={d} />
    </svg>
  );
}
// Remember the server version this tab reloaded for before navigating, so a
// page that is still old after one reload can carry on instead of looping.
function reloadForVersion(version) {
  const storage = typeof window !== "undefined" ? window.sessionStorage : null;
  markReloadedVersion(storage, version);
  if (typeof window !== "undefined") window.location.reload();
}
export default function Workspace({ access = null }) {
  const api = useDesk();
  const ended = useRef(false);
  useEffect(() => {
    if (!api.denied || !access?.onEnded || ended.current) return;
    if (api.denial?.status && api.denial.status !== 401) return;
    ended.current = true;
    access.onEnded(api.denial || { code: "ACCESS_ENDED" });
  }, [api.denied, api.denial, access]);
  if (api.denied)
    return (
      <main className="cc splash">
        <div className="splash-rail">
          <strong>Contact Center</strong>
        </div>
        <div className="splash-body">
          <div className="splash-form">
            <p role="alert">Access ended. Sign in to continue.</p>
            {access ? null : <a href="/__login">Sign in</a>}
          </div>
        </div>
      </main>
    );
  if (!api.state)
    return (
      <main className="cc splash">
        <div className="splash-rail">
          <strong>Contact Center</strong>
        </div>
        <div className="splash-body">
          <div className="splash-form">
            {api.reload?.needed ? (
              <>
                <p role="alert">A new version is ready. Reload this page to continue.</p>
                <div className="line">
                  <button
                    type="button"
                    onClick={() => reloadForVersion(api.reload?.pageVersion)}
                  >
                    Reload
                  </button>
                </div>
              </>
            ) : api.stale ? (
              <>
                <p role="alert">Unable to load the workspace.</p>
                <div className="line">
                  <button onClick={api.refresh}>Retry</button>
                </div>
              </>
            ) : (
              <p role="status">Loading your workspace…</p>
            )}
          </div>
        </div>
      </main>
    );
  return <Shell api={api} access={access} />;
}

function Shell({ api, access }) {
  const [page, setPage] = useState("work"),
    [setupSection, setSetupSection] = useState(""),
    [historyCall, setHistoryCall] = useState(""),
    [id, setId] = useState(""),
    [theme, setTheme] = useState("system"),
    [drafts, setDrafts] = useState({}),
    [ringerOpen, setRingerOpen] = useState(false),
    [hidden, collapse] = useState(false),
    [transferPanel, setTransferPanel] = useState(null),
    [transferFocus, setTransferFocus] = useState(null),
    [ownPasswordOpen, setOwnPasswordOpen] = useState(false),
    [transferNow, setTransferNow] = useState(() => Date.now());
  const heading = useRef(null),
    changePassword = useRef(null),
    setupDirty = useRef(false),
    seededDrafts = useRef(""),
    dirtyDrafts = useRef(new Set()),
    draftTimers = useRef(new Map()),
    draftInflight = useRef(new Map()),
    draftsRef = useRef({}),
    draftEpoch = useRef(0),
    endedDraftCalls = useRef(new Set());
  const previousOffer = useRef(null);
  const navRef = useRef(null);
  const lastRoute = useRef({ page: "", section: "", hash: "" });
  useScrollFade(navRef, page);
  const [notice, explain] = useState("");
  const [finishedMain, setFinishedMain] = useState(null);
  const [mainStatus, setMainStatus] = useState("loading");
  const [finishedContact, setFinishedContact] = useState(null);
  const [finishedAll, setFinishedAll] = useState(null);
  const [allStatus, setAllStatus] = useState("idle");
  const [finishedPulse, pulseFinished] = useState(0);
  const prevLiveIds = useRef(null);
  const permissions = Array.isArray(access?.permissions) ? access.permissions : null;
  const identity = signedInIdentity(access?.person);
  const roleName = access?.role_name || identity?.role || "";
  const transfersOn = api.state.transfersEnabled !== false;
  const busyLines = api.state.busyLinesEnabled !== false;
  const liveMode = api.state.mode === "live";
  const deskId = access && liveMode ? access.person?.staff_id || api.state.viewer?.agentId || "" : id;
  const strictDesk = Boolean(access && liveMode);
  const liveDesk = desk(api.state, deskId, undefined, { noFallback: strictDesk });
  const stageContactId = liveDesk.stage?.contact_id || "";
  const recordsPage = page === "operations" || page === "history";
  const retryFinished = () => pulseFinished((n) => n + 1);
  // Switching between Supervisor and History reloads the finished list, so a
  // call that ended while the other tab was open shows up right away.
  // A call leaves the live state when it is finished (disposed after wrap-up
  // or ended without wrap-up). Only then do finished scopes reload; ordinary
  // state pushes never refetch them.
  useEffect(() => {
    const ids = api.state.snapshot.calls.map((c) => c.id);
    const previous = prevLiveIds.current;
    if (previous && previous.some((callId) => !ids.includes(callId)))
      pulseFinished((n) => n + 1);
    prevLiveIds.current = ids;
  }, [api.state]);
  useEffect(() => {
    let alive = true;
    setMainStatus((status) => (status === "ready" ? "ready" : "loading"));
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    fetchFinishedScope(
      "/api/calls/finished?since=" + encodeURIComponent(start.toISOString()),
      { request },
    ).then((result) => {
      if (!alive) return;
      if (result.ok) {
        setFinishedMain(result.data);
        setMainStatus("ready");
      } else {
        setMainStatus("error");
      }
    });
    return () => {
      alive = false;
    };
  }, [finishedPulse]);
  useEffect(() => {
    if (!stageContactId) {
      setFinishedContact(null);
      return;
    }
    let alive = true;
    fetchFinishedScope(
      "/api/calls/finished?contact=" + encodeURIComponent(stageContactId),
      { request },
    ).then((result) => {
      if (alive && result.ok)
        setFinishedContact({ contactId: stageContactId, ...result.data });
    });
    return () => {
      alive = false;
    };
  }, [stageContactId, finishedPulse]);
  useEffect(() => {
    if (!recordsPage) {
      setFinishedAll(null);
      setAllStatus("idle");
      return;
    }
    let alive = true;
    setAllStatus("loading");
    fetchFinishedScope("/api/calls/finished", { request }).then((result) => {
      if (!alive) return;
      if (result.ok) {
        setFinishedAll(result.data);
        setAllStatus("ready");
      } else {
        setAllStatus("error");
      }
    });
    return () => {
      alive = false;
    };
  }, [page, finishedPulse]);
  const finishedParts = [finishedMain];
  if (finishedContact?.contactId === stageContactId)
    finishedParts.push(finishedContact);
  if (recordsPage) finishedParts.push(finishedAll);
  const viewState = finishedParts.some(Boolean)
    ? {
        ...api.state,
        snapshot: mergeSnapshotWithFinished(api.state.snapshot, finishedParts),
      }
    : api.state;
  const linesState = linesStateFrom(viewState);
  const base = desk(viewState, deskId, undefined, { noFallback: strictDesk });
  // Losing call:own during a live call keeps the call controls and outcome
  // form until wrap-up is saved; an offer is withdrawn instead.
  const finishing = Boolean(base.call || base.wrap);
  const pagePerms = pagePermissions(permissions, { finishing });
  const allowed = (button) => {
    if (
      !transfersOn &&
      (button === "callTransfer" || button === "callTransferOutside" || button === "callBringIn")
    )
      return false;
    return !access || canUseButton(pagePerms, button);
  };
  const phoneViewerId = strictDesk
    ? deskId
    : api.state.viewer?.agentId || base.agent?.id || id;
  const transferJoinCall =
    (viewState.snapshot.calls ?? [])
      .map((c) => transferPhoneCall(c, phoneViewerId))
      .find(Boolean) || null;
  const [spOpen, setSpOpen] = useState(false);
  const phone = useSoftphone({
    agentId: base.agent?.id || null,
    callId: deskId && base.call && base.call.agent_id === base.agent?.id
        ? base.call.id
        : transferJoinCall,
    onCallEnded: () => {
      try {
        void api.refresh();
      } catch {}
    },
  });
  // Every Center change made without a press (offers, caller hang-up,
  // callbacks, recording states) reaches this page over a tiny persistent
  // staff notice socket on the sound program, then reads /api/state once.
  // The 2.5 s poll and /api/events stay as the safety net.
  useEffect(() => {
    const agentId = base.agent?.id || null;
    if (!agentId || !base.softphone || typeof window === "undefined") return undefined;
    return startStaffNotice({
      agentId,
      tab: typeof window !== "undefined" ? window.name || "" : "",
      onChanged: () => api.scheduleRefresh?.(),
    }).stop;
  }, [base.agent?.id, base.softphone, api.scheduleRefresh]);
  // A refused phone Call or Answer sends presence again and retries once by
  // itself. The site changed nothing when it refused, so the retry is safe.
  const wrappedPost = (path, body, title, options = {}) => {
    const action = body?.action;
    const retryable = action === "outbound" || action === "answer";
    const retry =
      typeof options?.retry === "function"
        ? options.retry
        : retryable
          ? async () => {
              try {
                await phone.refreshPresence();
              } catch {}
            }
          : undefined;
    return api.post(path, body, title, retry ? { ...options, retry } : options);
  };
  const onEvent = async (event) => {
    if (!event || typeof event !== "object") {
      return { ok: false, error: "Nothing to save." };
    }
    let path;
    let body;
    let title;
    switch (event.type) {
      case LINE_EVENTS.callbackClaim:
        path = "callbacks";
        body = { action: "claim", callbackId: event.callbackId, agentId: event.agentId };
        title = "Calling back";
        break;
      case LINE_EVENTS.callbackDecline:
        path = "callbacks";
        body = { action: "decline", callbackId: event.callbackId, agentId: event.agentId };
        title = "Declining callback";
        break;
      case LINE_EVENTS.callbackReopen:
        path = "callbacks";
        body = { action: "reopen", callbackId: event.callbackId };
        title = "Reopening callback";
        break;
      case LINE_EVENTS.callbackRetry:
        path = "callbacks";
        body = { action: "retry", callbackId: event.callbackId, agentId: event.agentId };
        title = "Calling back";
        break;
      case LINE_EVENTS.callbackClose:
        path = "callbacks";
        body = {
          action: "close",
          callbackId: event.callbackId,
          reason: event.reason ?? "closed",
        };
        title = "Closing callback";
        break;
      case LINE_EVENTS.callbackCreate:
        path = "callbacks";
        body = {
          action: "create",
          phone: event.phone,
          name: event.name,
          reason: event.reason,
          lineId: event.lineId,
        };
        title = "Saving callback";
        break;
      case LINE_EVENTS.lineSave:
        path = "lines";
        body = { lineId: event.lineId, settings: event.settings };
        title = "Saving line";
        break;
      default:
        return { ok: false, error: "Unknown action." };
    }
    const ok = await wrappedPost(path, body, title);
    return ok
      ? { ok: true }
      : { ok: false, error: "Could not save. Check the message at the top of the page." };
  };
  const d = {
    ...api,
    ...desk(viewState, deskId, phone, { noFallback: strictDesk }),
    state: linesState,
    allowed,
    role: roleName,
    permissions: pagePerms,
    post: wrappedPost,
    onEvent,
    now: Date.now(),
    phone,
    finishedMainStatus: mainStatus,
    recordsStatus: allStatus,
    retryFinished,
    closedCallbacksCount:
      typeof finishedMain?.closedCallbacksCount === "number"
        ? finishedMain.closedCallbacksCount
        : null,
  };
  const {
    s,
    agent,
    staff,
    stage,
    call,
    wrap,
    offer,
    stale,
    disabled,
    post,
    pending,
    live,
    softphone: softphoneOn,
  } = d;
  d.softphoneOn = Boolean(softphoneOn);
  const supervisionMode =
    barView(d.state, { allowed: d.allowed, viewer: d.viewer, now: d.now })?.mode || "";
  // Transfer screens: shown whenever this person has a transfer call in the
  // saved snapshot (or pressed Transfer on an ordinary call). Everything the
  // screen draws comes from one saved call through wire.mjs.
  const viewerId = strictDesk
    ? deskId
    : api.state.viewer?.agentId || agent?.id || id;
  const transferSnapshot = api.state.snapshot;
  const focusedCall = transferFocus
    ? (transferSnapshot.calls ?? []).find((c) => c.id === transferFocus) ?? null
    : null;
  const focusedHasWork = focusedCall ? transferWork(focusedCall, viewerId) : false;
  const transferCall =
    focusedCall && (focusedHasWork || transferPanel)
      ? focusedCall
      : pickTransferCall(transferSnapshot, viewerId);
  const transferRecord = transferCall
    ? buildRecord(
        {
          ...transferRecordInput({
            snapshot: transferSnapshot,
            viewerId,
            now: transferNow,
            panel: transferPanel,
            call: transferCall,
          }),
          allowed: d.allowed,
        },
      )
    : null;
  const transferCallId = transferCall?.id ?? null;
  const focusedCallId = focusedCall?.id ?? null;
  const [transferMuted, setTransferMuted] = useState(false);
  useEffect(() => {
    setTransferMuted(false);
  }, [transferCallId, viewerId]);
  const transferIsMuted = Boolean(softphoneOn ? phone.muted : transferMuted);
  useEffect(() => {
    if (!transferCallId) return;
    setTransferNow(Date.now());
    const timer = setInterval(() => setTransferNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [transferCallId]);
  useEffect(() => {
    if (!transferFocus) return;
    if (!focusedCallId || (!focusedHasWork && !transferPanel)) {
      setTransferFocus(null);
      if (!focusedCallId) setTransferPanel(null);
    }
  }, [transferFocus, focusedCallId, transferPanel, focusedCall, focusedHasWork]);
  async function requestCallAction(callId, body, title) {
    const withAgent =
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      !Object.hasOwn(body, "agentId") &&
      agent?.id
        ? { ...body, agentId: agent.id }
        : body;
    const result = await api.command(
      "calls/" + encodeURIComponent(callId),
      withAgent,
      title,
    );
    if (result.ok) return result;
    const message =
      result.status === 403 && result.code === "FORBIDDEN"
        ? result.detail || errorText("stale")
        : errorText(result.code);
    return { ...result, message };
  }
  async function onTransferAction(action) {
    if (!transferCall) return { ok: false, message: errorText("stale") };
    // Back on the owner-lost screen rejoins the call room. The relay then
    // reports the person live and the Center resumes the call for them.
    if (action?.type === "back") {
      try {
        const ok = await phone.returnToCall(transferCall.id);
        return ok ? { ok: true } : { ok: false, message: "The phone could not reconnect. Try again." };
      } catch {
        return { ok: false, message: "The phone could not reconnect. Try again." };
      }
    }
    const command = transferRouteAction(action, transferCall);
    if (!command) return { ok: false, message: errorText("unknown_action") };
    return requestCallAction(transferCall.id, command, "Updating call");
  }
  const onTransferMute = () => {
    if (softphoneOn && phone?.setMuted) {
      phone.setMuted(!phone.muted);
      return { ok: true };
    }
    // Without the browser softphone there is no microphone here to mute.
    // Keep the toggle local to this viewer so it never mutes someone else's leg.
    setTransferMuted((value) => !value);
    return { ok: true };
  };
  const onTransferHold = () =>
    transferCall
      ? requestCallAction(
          transferCall.id,
          { action: transferCall.state === "held" ? "unhold" : "hold" },
          "Updating call",
        )
      : { ok: false, message: errorText("stale") };
  const openTransfer = () => {
    if (allowed("callTransfer") === false) return;
    const callId = call?.id ?? stage?.id ?? null;
    if (!callId) return;
    setTransferFocus(callId);
    setTransferPanel("transfer");
  };
  const callbackOffer =
    agent?.id ? callbackOfferView(linesState, agent.id, d.now) : null;
  const callbackNotice = call ? callbackNoticeForCall(linesState, call) : null;
  const offerRinging =
    softphoneOn && offer?.state === "agent_ringing" && offer?.agent_id === agent?.id;
  const onLiveCall = access?.onLiveCall;
  useEffect(() => {
    onLiveCall?.(Boolean(stage || call || wrap || offer || offerRinging));
  }, [onLiveCall, stage, call, wrap, offer, offerRinging]);
  const spTarget = softphoneOn
    ? (call && call.agent_id === agent?.id ? call.id : "") ||
      transferJoinCall ||
      (offer &&
      offer.offered_agent_id === agent?.id &&
      (stage?.state === "queued" || offerRinging)
        ? offer.id
        : "")
    : "";
  const spTargetPrev = useRef("");
  useEffect(() => {
    if (!softphoneOn) return;
    if (!spTarget) {
      if (spTargetPrev.current && phone.callId) phone.disconnect();
      spTargetPrev.current = "";
      return;
    }
    const previousTarget = spTargetPrev.current;
    spTargetPrev.current = spTarget;
    // Hang up disconnects the phone before the site answers. Wait for the
    // command to settle rather than joining the same call again while it ends;
    // if the command fails, the call is still active and this reconnects.
    if (pending) return;
    if (
      shouldJoinPhoneCall({
        status: phone.status,
        callId: phone.callId,
        target: spTarget,
        previousTarget,
        lastClose: phone.lastClose,
      })
    ) {
      void phone.connect(spTarget);
    }
  }, [softphoneOn, spTarget, phone.status, phone.callId, phone.lastClose, pending]);
  const ringer = useRinger({
    agentId: agent?.id,
    snapshot: api.state.snapshot,
    stale,
  });
  const visibleViews = Object.fromEntries(
    Object.entries(views).filter(([key]) => !access || canSeeView(pagePerms, key)),
  );
  const title = views[page] || extra[page] || views.work;
  // A role change (or wrap-up ending) can take the open page away; move to
  // the first page this person can still see instead of drawing nothing.
  useEffect(() => {
    if (!access) return;
    if (Object.hasOwn(extra, page)) return;
    if (!Object.hasOwn(views, page)) return;
    if (canSeeView(pagePerms, page)) return;
    setPage(firstPage(page, pagePerms));
  }, [access, page, permissions, finishing]);
  useEffect(() => {
    if (page !== "setup" || !access) return;
    const sections = setupSectionsFor(access, { busyLines });
    if (sections.includes(setupSection)) return;
    setSetupSection(sections[0] || "");
  }, [access, page, permissions, finishing, setupSection, busyLines]);
  useEffect(() => {
    const prior = previousOffer.current;
    const offer =
      stage?.state === "queued" ||
      (softphoneOn &&
        stage?.state === "agent_ringing" &&
        stage?.agent_id === agent?.id)
        ? stage.id
        : null;
    if (
      !softphoneOn &&
      prior?.agent === agent?.id &&
      prior?.offer &&
      prior.offer !== offer &&
      prior.offer !== call?.id &&
      !stale
    ) {
      const item = s.calls.find((x) => x.id === prior.offer);
      explain(
        item?.state === "queued"
          ? "The previous offer was reassigned."
          : "The previous caller is no longer waiting.",
      );
    }
    previousOffer.current = { offer, agent: agent?.id };
  }, [
    stage?.id,
    stage?.state,
    stage?.agent_id,
    agent?.id,
    call?.id,
    stale,
    s.calls,
    softphoneOn,
  ]);
  const [saved, cheer] = useState("");
  const wrapping = useRef(null);
  useEffect(() => {
    const wrapId = wrap?.id || null;
    const prior = wrapping.current;
    if (!prior) {
      wrapping.current = wrapId;
      return;
    }
    if (prior === wrapId) return;
    const savedCall = s.calls.find((c) => c.id === prior);
    if (!savedCall?.disposition) {
      // Keep waiting for the finished-call fetch that now carries the
      // disposed call, unless a new wrap-up replaced it.
      if (wrapId) wrapping.current = wrapId;
      return;
    }
    wrapping.current = wrapId;
    const count = s.calls.filter(
      (c) =>
        c.agent_id === agent?.id &&
        c.disposition &&
        new Date(c.created_at).toDateString() === new Date().toDateString(),
    ).length;
    cheer(
      "Call saved. " + count + (count === 1 ? " call" : " calls") + " today.",
    );
  }, [wrap?.id, s.calls, agent?.id]);
  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => cheer(""), 4000);
    return () => clearTimeout(t);
  }, [saved]);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => explain(""), 6000);
    return () => clearTimeout(t);
  }, [notice]);
  useEffect(() => {
    function allowedKey(key) {
      if (Object.hasOwn(views, key)) return !access || canSeeView(pagePerms, key);
      return Object.hasOwn(extra, key);
    }
    function route() {
      const raw = location.hash.slice(1);
      const cut = raw.indexOf("?");
      let key = cut >= 0 ? raw.slice(0, cut) : raw;
      let askedSection = "";
      if (key.startsWith("setup/")) {
        askedSection = key.slice("setup/".length);
        key = "setup";
      }
      let callId = "";
      if (key === "history" && cut >= 0) {
        const candidate = new URLSearchParams(raw.slice(cut + 1)).get("call") || "";
        if (/^[A-Za-z0-9_.:-]{1,200}$/.test(candidate)) callId = candidate;
      }
      const sections = setupSectionsFor(access, { busyLines });
      const section =
        key === "setup"
          ? sections.includes(askedSection)
            ? askedSection
            : sections[0] || ""
          : "";
      const hash =
        key === "setup" && askedSection && askedSection === section
          ? "setup/" + section
          : key;
      const here = lastRoute.current;
      const sameSection =
        here.page === "setup" && key === "setup" && here.section === section;
      if (
        setupDirty.current &&
        (here.page === "setup" || key === "setup") &&
        !sameSection &&
        !confirm("Discard unsaved setup changes?")
      ) {
        history.replaceState(null, "", "#" + (here.hash || "setup"));
        return;
      }
      if (key === "setup" && askedSection && askedSection !== section) {
        history.replaceState(null, "", "#" + hash);
      }
      lastRoute.current = { page: key, section, hash };
      setHistoryCall(callId);
      if (!access) {
        const nextKey = allowedKey(key) ? key : "work";
        setPage(nextKey);
        setSetupSection(nextKey === "setup" ? section : "");
        return;
      }
      const next =
        Object.hasOwn(extra, key) && allowedKey(key)
          ? key
          : firstPage(key, pagePerms);
      setPage(next);
      setSetupSection(next === "setup" ? section : "");
    }
    route();
    window.addEventListener("hashchange", route);
    try {
      setTheme(localStorage.getItem("cc-theme") || "system");
    } catch {}
    return () => window.removeEventListener("hashchange", route);
  }, [access, permissions, finishing, busyLines]);
  useEffect(() => {
    document.title = title + " · Contact Center";
    heading.current?.focus({ preventScroll: true });
    heading.current?.closest("main").scrollTo(0, 0);
    window.scrollTo(0, 0);
  }, [page, title, setupSection]);
  const ringOfferId = ringer.offer?.id || "";
  useEffect(() => {
    const base = title + " · Contact Center";
    if (!ringOfferId) {
      document.title = base;
      return;
    }
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    if (reduced) {
      document.title = "Incoming call · Contact Center";
      return () => {
        document.title = base;
      };
    }
    let alerting = true;
    document.title = "Incoming call · Contact Center";
    const timer = setInterval(() => {
      alerting = !alerting;
      document.title = alerting ? "Incoming call · Contact Center" : base;
    }, 900);
    return () => {
      clearInterval(timer);
      document.title = base;
    };
  }, [ringOfferId, title]);
  useEffect(() => {
    if (id) return;
    let saved = "";
    try {
      saved = savedAgentId(localStorage, staff);
    } catch {}
    if (saved) {
      setId(saved);
      return;
    }
    if (agent) setId(agent.id);
  }, [agent, id, staff]);
  // Seed saved drafts once per agent so a refresh recovers notes, then save
  // edits back to the server. Local edits always win over polled state.
  useEffect(() => {
    if (!agent?.id || seededDrafts.current === agent.id) return;
    seededDrafts.current = agent.id;
    const rows = (api.state?.drafts || []).filter(
      (row) => row.agent_id === agent.id,
    );
    const seeded = {};
    for (const row of rows) {
      const entry = {};
      if (row.notes) entry.notes = row.notes;
      if (row.outcome) entry.outcome = row.outcome;
      if (Object.keys(entry).length) seeded[row.call_id] = entry;
    }
    for (const timer of draftTimers.current.values()) clearTimeout(timer);
    draftTimers.current.clear();
    dirtyDrafts.current.clear();
    draftEpoch.current += 1;
    draftsRef.current = seeded;
    setDrafts(seeded);
  }, [agent?.id]);
  // Draft saves are only accepted while the call is live. Once a call ends,
  // its wrap-up outcome is saved on dispose, so stop pending draft timers.
  useEffect(() => {
    const ended = new Set(
      (api.state?.snapshot?.calls ?? [])
        .filter((c) => c.state === "ended" || c.disposition)
        .map((c) => c.id),
    );
    endedDraftCalls.current = ended;
    for (const key of ended) {
      const timer = draftTimers.current.get(key);
      if (timer) clearTimeout(timer);
      draftTimers.current.delete(key);
      dirtyDrafts.current.delete(key);
    }
  }, [api.state]);
  useEffect(() => {
    if (!agent?.id) return;
    for (const key of [...dirtyDrafts.current]) {
      if (endedDraftCalls.current.has(key)) continue;
      const draft = drafts[key];
      if (!draft) continue;
      const previous = draftTimers.current.get(key);
      if (previous) clearTimeout(previous);
      const timer = setTimeout(() => {
        draftTimers.current.delete(key);
        if (endedDraftCalls.current.has(key)) return;
        const current = drafts[key];
        if (!current) return;
        const epoch = draftEpoch.current;
        const payload = {
          agentId: agent.id,
          notes: current.notes || "",
          outcome: current.outcome || null,
        };
        const save = (async () => {
          try {
            await request("/api/calls/" + encodeURIComponent(key) + "/draft", payload);
            if (draftEpoch.current !== epoch) return;
            const latest = draftsRef.current[key];
            if (
              latest &&
              (latest.notes || "") === payload.notes &&
              (latest.outcome || null) === payload.outcome
            ) {
              dirtyDrafts.current.delete(key);
            }
          } catch (error) {
            // A call that finished while the draft was saving no longer needs a
            // draft; anything else is worth telling the agent about.
            if (![404, 409].includes(error?.status)) {
              api.setError(
                "Notes draft could not be saved. Check your connection.",
              );
            }
          }
        })();
        draftInflight.current.set(key, save);
        void save.finally(() => {
          if (draftInflight.current.get(key) === save) draftInflight.current.delete(key);
        });
      }, 500);
      draftTimers.current.set(key, timer);
    }
  }, [drafts, agent?.id]);
  useEffect(
    () => () => {
      for (const timer of draftTimers.current.values()) clearTimeout(timer);
      draftTimers.current.clear();
    },
    [],
  );
  const hasDraft = Object.values(drafts).some(
    (x) => x?.notes || x?.outcome,
  );
  const savedDraft = (api.state?.drafts || []).some(
    (row) => row && (row.notes || row.outcome),
  );
  const reloadBlocked =
    Boolean(call || wrap || offer || stage) ||
    (api.state?.snapshot?.calls?.length || 0) > 0;
  const reloadSafe = safeToAutoReload({
    activeCall: reloadBlocked,
    draft: hasDraft || savedDraft,
    dialogOpen: Boolean(transferPanel || spOpen || ringerOpen),
  });
  useEffect(() => {
    if (!api.reload?.needed || !reloadSafe) return;
    const domDialog =
      typeof document !== "undefined" &&
      Boolean(document.querySelector('[role="dialog"], dialog[open]'));
    if (domDialog) return;
    reloadForVersion(api.reload?.pageVersion);
  }, [api.reload?.needed, api.reload?.pageVersion, reloadSafe]);
  useEffect(() => {
    if (!hasDraft) return;
    function warn(e) {
      e.preventDefault();
      e.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasDraft]);
  useEffect(() => {
    if (!agent) return;
    function onKeyDown(e) {
      if (api.disabled) return;
      if (transferCall && transferRecord?.bar?.actions?.includes("mute")) {
        const transferMute = shortcutAction({
          key: e.key,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          altKey: e.altKey,
          target: e.target,
          hasCall: true,
          connected: true,
          muted: transferIsMuted,
        });
        if (transferMute === "mute" || transferMute === "unmute") {
          e.preventDefault();
          onTransferMute();
          return;
        }
      }
      const action = shortcutAction({
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        target: e.target,
        hasOffer: Boolean(offer) && !call && !wrap,
        offeredToMe: offer?.offered_agent_id === agent.id,
        hasCall: Boolean(call),
        connected: Boolean(
          call &&
            ["held", "bridged"].includes(call.state) &&
            !needsTransferScreen(call),
        ),
        muted: Boolean(softphoneOn ? phone.muted : call?.muted),
        held: call?.state === "held",
      });
      if (!action) return;
      e.preventDefault();
      if (action === "answer") {
        post(
          "calls",
          { action: "answer", agentId: agent.id, callId: offer.id },
          "Answering",
        )
          .then((ok) => {
            if (ok && page !== "work") location.hash = "work";
          });
      } else if (action === "decline") {
        api.post(
          "calls",
          { action: "decline", agentId: agent.id, callId: offer.id },
          "Declining",
        );
      } else if (["mute", "unmute"].includes(action) && softphoneOn) {
        phone.setMuted(action === "mute");
      } else if (["mute", "unmute", "hold", "unhold"].includes(action)) {
        if (
          ["hold", "unhold"].includes(action) &&
          call.control_state?.hold === "pending"
        )
          return;
        api.post(
          "calls/" + encodeURIComponent(call.id),
          { action },
          "Updating call",
        );
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [agent, offer, call, wrap, api.disabled, api.post, page, softphoneOn, phone, transferCall, transferIsMuted, transferRecord, onTransferMute]);
  function change(key, patch) {
    setDrafts((prev) => {
      const next = {
        ...prev,
        [key]: patch ? { ...prev[key], ...patch } : null,
      };
      draftsRef.current = next;
      return next;
    });
    if (patch) dirtyDrafts.current.add(key);
    else {
      dirtyDrafts.current.delete(key);
      const timer = draftTimers.current.get(key);
      if (timer) clearTimeout(timer);
      draftTimers.current.delete(key);
    }
  }
  // Cancel a pending debounced draft save before disposing a call, so the
  // timer cannot fire after the call is finished and trigger a 409. A save
  // already on the wire is awaited before the dispose is sent.
  function cancelDraft(key) {
    dirtyDrafts.current.delete(key);
    const timer = draftTimers.current.get(key);
    if (timer) clearTimeout(timer);
    draftTimers.current.delete(key);
    return draftInflight.current.get(key) || Promise.resolve();
  }
  if (access?.finishing)
    return (
      <div className="cc" data-theme={theme}>
        <main className="finishing">
          <FinishingWorkspace
            key={wrap?.id || offer?.id || call?.id || "finishing"}
            d={d}
          />
        </main>
      </div>
    );
  return (
    <div className="cc" data-theme={theme} data-page-version={pageVersionMark()}>
      <RingerAudio ringer={ringer} />
      <a
        className="skip"
        href="#main"
        onClick={(e) => {
          e.preventDefault();
          heading.current.focus();
        }}
      >
        Skip to content
      </a>
      <div className="frame">
      <aside className="side" aria-label="Workspace">
        <div className="side-head">
          <strong className="product">Contact Center</strong>
          {(identity || agent) && (
            <div className="me">
              {identity && (
                <div className="me-identity">
                  <strong className="me-name">{identity.name}</strong>
                  {roleName && (
                    <span className="me-role">{roleName}</span>
                  )}
                </div>
              )}
              {agent && (
                <div className="me-controls">
                  {!(access && live) && (
                    <select
                      aria-label="Agent"
                      value={agent.id}
                      disabled={!!call || !!wrap || disabled}
                      onChange={(e) => {
                        if (
                          !setupDirty.current ||
                          confirm("Discard unsaved setup changes?")
                        ) {
                          const next = e.target.value;
                          setId(next);
                          try {
                            localStorage.setItem(AGENT_STORAGE_KEY, next);
                          } catch {}
                        }
                      }}
                    >
                      {staff.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.display_name}
                        </option>
                      ))}
                    </select>
                  )}
                  <span
                    className={
                      "presence " +
                      (agent.status === "Available" ? "on" : "off")
                    }
                  >
                    <select
                      aria-label="Availability"
                      value={agent.pending_status || agent.status}
                      disabled={disabled || !!wrap}
                      onChange={(e) =>
                        post(
                          "agent",
                          { agentId: agent.id, status: e.target.value },
                          "Changing availability",
                        )
                      }
                    >
                      {["Available", "Busy", "Away", "Break", "Offline"].map(
                        (status) => (
                          <option key={status}>{status}</option>
                        ),
                      )}
                    </select>
                  </span>
                </div>
              )}
            </div>
          )}
          {showPhoneOffNotice(agent, phone, d.softphoneOn) && (
            <div className="phone-off-line" role="status">
              <span>Your phone is off, so calls won't ring here.</span>
              <button
                type="button"
                onClick={() => {
                  try {
                    void phone.activate();
                  } catch {}
                }}
              >
                Start phone
              </button>
            </div>
          )}
        </div>
        <nav ref={navRef} aria-label="Pages">
          {Object.entries({ ...visibleViews, ...extra }).map(([k, v]) => (
            <a
              key={k}
              href={"#" + k}
              aria-current={page === k ? "page" : undefined}
            >
              <NavIcon name={k} />
              <span>{v}</span>
            </a>
          ))}
        </nav>
        <div className="worklist"><Worklist d={d} /></div>
      <footer>
        <div className="foot-info">
          {!live ? <strong>Practice mode, made-up data</strong> : null}
          <span>
            {stale
              ? "Updates paused"
              : "Updated " + new Date(api.updated).toLocaleTimeString()}
          </span>
        </div>
        <div className="foot-theme">
          <span aria-hidden="true">Theme</span>
          <select
            aria-label="Theme"
            value={theme}
            onChange={(e) => {
              setTheme(e.target.value);
              try {
                localStorage.setItem("cc-theme", e.target.value);
              } catch {}
            }}
          >
            {["system", "light", "dark"].map((t) => (
              <option key={t} value={t}>
                {t[0].toUpperCase() + t.slice(1)}
              </option>
            ))}
          </select>
        </div>
        <div className="foot-actions">
          {page === "work" && (
            <button
              className="text"
              onClick={() => collapse(!hidden)}
              aria-expanded={!hidden}
            >
              {hidden ? "Show side panel" : "Hide side panel"}
            </button>
          )}
          <button
            className="text"
            type="button"
            aria-expanded={ringerOpen}
            onClick={() => setRingerOpen(!ringerOpen)}
          >
            Ringer
          </button>
          {access ? (
            <>
              <button
                ref={changePassword}
                className="text"
                type="button"
                onClick={() => setOwnPasswordOpen(true)}
              >
                Change password
              </button>
              <button className="text" type="button" onClick={access.signOut}>
                Sign out
              </button>
            </>
          ) : (
            (live || process.env.NODE_ENV === "production") && (
              <a href="/__logout">Sign out</a>
            )
          )}
        </div>
      </footer>
      </aside>
      {transferRecord && transferCall ? (
        <TransferScreen
          key={transferCall.id + ":" + viewerId}
          record={transferRecord}
          panel={transferPanel}
          onPanel={setTransferPanel}
          onAction={onTransferAction}
          muted={transferIsMuted}
          held={transferCall.state === "held"}
          onToggleMute={onTransferMute}
          onToggleHold={onTransferHold}
          allowed={d.allowed}
          draft={drafts[transferCall.id] || {}}
          live={live}
          onDraft={(patch) => change(transferCall.id, patch)}
          onSaved={() => {
            cancelDraft(transferCall.id);
            change(transferCall.id, null);
          }}
        />
      ) : (
      <div className="sheet">
      <header>
        {access?.endingSoon && (
          <SessionNotice
            expiresAt={access.expiresAt}
            onSignedOut={access.onSessionSignedOut}
          />
        )}
        {d.softphoneOn && (
          <div className="sp-bar">
            <SoftphoneStatus
              phone={phone}
              onOpen={() => setSpOpen((v) => !v)}
              expanded={spOpen}
              supervisionMode={supervisionMode}
            />
            {spOpen && (
              <SoftphonePanel phone={phone} onClose={() => setSpOpen(false)} />
            )}
          </div>
        )}
        {callbackOffer ? (
          <CallbackOfferCard offer={callbackOffer} onEvent={onEvent} allowed={d.allowed} />
        ) : (
          <CallBar d={d} page={page} onTransfer={openTransfer} staffNote={<StaffNote d={d} />} />
        )}
        <SupervisionBar d={d} />
        {callbackNotice && (
          <CallbackNotice
            notice={callbackNotice}
            onEvent={onEvent}
            disabled={disabled}
            allowed={d.allowed}
          />
        )}
        {ringerOpen && <RingerPanel ringer={ringer} />}
        {!ringerOpen && <RingerNotice ringer={ringer} />}
        {d.state.testRun?.active && allowed("setupSave") && (
          <div className="notice" role="status">
            Test calls are running until{" "}
            {new Date(d.state.testRun.expiresAt).toLocaleTimeString([], {
              hour: "numeric",
              minute: "2-digit",
            })}
            .
          </div>
        )}
        {possiblyOpenCalls({ calls: s.calls }, d.agent?.id ?? viewerId).map((openCall) => (
          <div className="notice alert" role="alert" key={openCall.id}>
            {hangupNotice(openCall)?.message}
            <button
              type="button"
              disabled={disabled}
              onClick={() =>
                post(
                  "calls/" + encodeURIComponent(openCall.id),
                  { action: "hangup" },
                  "Hanging up",
                )
              }
            >
              Hang up
            </button>
          </div>
        ))}
        {agent?.pending_status && (
          <div className="notice">
            Switching to {agent.pending_status} after wrap-up
          </div>
        )}
        {api.state.switchMismatch && (
          <div className="notice alert" role="alert">
            {api.state.switchMismatch.message ||
              "This page and the call service are set up differently. Pressing is paused until they match."}
          </div>
        )}
        {stale && !pending && (
          <div className="notice alert" role="alert">
            Reconnecting
            <button onClick={api.refresh}>Reconnect</button>
          </div>
        )}
        {api.error && (
          <div className="notice alert" role="alert">
            {visibleText(api.error, { empty: "" })}
            <button onClick={() => api.setError("")}>Dismiss</button>
          </div>
        )}
        {api.reload?.needed && (
          <div className="notice" role="status">
            A new version is ready. Reload this page when your call and notes are done.
            <button
              type="button"
              onClick={() => reloadForVersion(api.reload?.pageVersion)}
            >
              Reload now
            </button>
          </div>
        )}
        {notice && (
          <div className="notice" role="status">
            {visibleText(notice, { empty: "" })}
          </div>
        )}
        <StatusNotice agent={agent} />
        {d.softphoneOn && agent?.softphone_notice?.message && (
          <div className="notice" role="status">
            {agent.softphone_notice.message}
          </div>
        )}
      </header>
      <div role="status" className={pending ? "progress" : "sr-only"}>
        {pending
          ? pending + "…"
          : stage?.state === "queued"
            ? "Incoming call in " +
              (s.queues.find((q) => q.id === stage.queue_id)?.name || "line")
            : ""}
      </div>
      {saved && !pending && (
        <div className="toast" role="status">
          {saved}
        </div>
      )}
      <main
        className={
          (page === "work" ? "flush" : "") + (hidden ? " compact" : "")
        }
      >
        {page === "work" ? (
          <h1
            ref={heading}
            tabIndex={-1}
            id="main"
            className="sr-only"
          >
            {title}
          </h1>
        ) : (
          <PageHead headingRef={heading} id="main" title={title} />
        )}
        <div hidden={page !== "work"} className="fill">
          <Work d={d} drafts={drafts} change={change} cancelDraft={cancelDraft} />
        </div>
        <div hidden={!["operations", "history"].includes(page)}>
          <Operations d={d} history={page === "history"} callId={page === "history" ? historyCall : ""} />
        </div>
        {["setup", "privacy"].includes(page) && (
          <Settings
            key={page + agent?.id}
            dirtyRef={setupDirty}
            d={d}
            privacy={page === "privacy"}
            access={access}
            section={setupSection}
          />
        )}
        {page === "reports" && <Reports canExport={allowed("reportsExport")} />}
        {Object.hasOwn(extra, page) && <Extras d={d} tab={page} />}
      </main>
      </div>
      )}
      </div>
      {ownPasswordOpen && access && (
        <OwnPassword
          onClose={() => {
            setOwnPasswordOpen(false);
            changePassword.current?.focus();
          }}
          onSignedOut={access.onSignedOut}
        />
      )}
    </div>
  );
}
