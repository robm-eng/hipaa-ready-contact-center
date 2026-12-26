// Telnyx Edge actors for the hosted Center. Everything here is wiring: the
// Center rules live in lib/center/core modules; sending lives in the separate
// stateless "sender" actor because actor methods/alarms share one thread and
// the SDK has no waitUntil/after-reply hook (see stateful-actor.d.ts).
// @ts-ignore shared relay-side import so Node tests resolve the Edge SDK
import { StatefulActor } from "../../../relay/src/actor-base.ts";
// @ts-ignore plain ESM shared with local Node proof
import { createCenterCore, createSenderCore } from "./core.mjs";
// @ts-ignore plain ESM
import { executeSavedCommand } from "../execute.mjs";
// @ts-ignore plain ESM
import { createTelnyxClient } from "../../telnyx-client.mjs";
// @ts-ignore plain ESM
import { createHistoryWriter } from "../../history/writer.mjs";
// @ts-ignore plain ESM
import { centerFetch } from "./http.mjs";
// @ts-ignore plain ESM
import { hostedHistoryStore } from "./history.mjs";
// @ts-ignore plain ESM
import { createSupervisionSweeper, relaySocketProbe } from "../supervision.mjs";
// @ts-ignore plain ESM shared with local Node proof
import { actorBaseSettings, actorEnv, actorConfigMissing, createActorSettingsCache, withActorEnv } from "./actor-env.mjs";
// @ts-ignore plain ESM shared with local Node proof
import { softphoneConfig } from "../../softphone.mjs";
// @ts-ignore plain ESM shared with local Node proof
import { createRecordingDueHook } from "../../recording/due-hook.mjs";
// @ts-ignore plain ESM shared with local Node proof
import { durableAlarmFailure, resetDurableAlarmBackoff } from "./alarm-retry.mjs";
// @ts-ignore plain ESM shared with local Node proof
import { actorStateSaver, durableHistoryHook, durableRecordingHook, readActorState } from "./durable-hooks.mjs";
// @ts-ignore plain ESM shared with local Node proof
import { createCenterBackgroundHook, createHistoryDueHook, createSenderArm, createSenderPort } from "./sender-wiring.mjs";
// @ts-ignore plain ESM shared with local Node proof
import { actorClient, hasActorBinding, tellActor } from "./actor-calls.mjs";
// @ts-ignore plain ESM shared with local Node proof
// @ts-ignore plain ESM shared with local Node proof
import { tellChangedStaff } from "./changed-notice.mjs";
// @ts-ignore plain ESM shared with local Node proof
import { actorAnswer } from "./wire.mjs";
// @ts-ignore plain ESM shared with local Node proof
import { refusalValue } from "./refusal.mjs";
// @ts-ignore plain ESM shared with local Node proof
import { flushPendingPress, pendingPressNextAt, queuePendingPress } from "./pending-save.mjs";

const CENTER_NAME = "center";
const SENDER_NAME = "sender";

function hasRoomsBinding(rooms: any): boolean {
  return hasActorBinding(rooms);
}

// A sender turn must not claim or fail a row while the secret it needs is
// still unread. The row stays due and the alarm keeps checking.
function senderDeferReason(row: any, settings: any, rooms: any): string | null {
  if (!String(settings?.TELNYX_API_KEY ?? "").trim()) return "TELNYX_API_KEY";
  if (row?.kind === "relay_control" || row?.kind === "relay_warm") {
    if (hasRoomsBinding(rooms)) return null;
    if (!softphoneConfig(settings).configured) return "SOFTPHONE_RELAY_SECRET";
  }
  return null;
}

function tellSenderEnsureAlarm(env: any): void {
  tellActor({
    from: "center",
    to: "sender",
    binding: env?.SENDER,
    name: SENDER_NAME,
    method: "ensureAlarm",
  });
}

function tellSenderSupervision(env: any): void {
  tellActor({
    from: "center",
    to: "sender",
    binding: env?.SENDER,
    name: SENDER_NAME,
    method: "noteSupervision",
  });
}

// Change types the Sender itself submits while a Sender turn is waiting on
// the Center. Telling it back from those turns would loop or create a false
// actor wait cycle; its own sweep state already covers them.
const SUPERVISION_TELL_SKIP_TYPES = new Set([
  "supervision.reap",
  "supervision.reconcile",
  "history.written",
  "outbox.due",
  "outbox.beginSend",
  "outbox.markResult",
  "center.meta",
  "recording.settings",
  "records.import",
  "records.import.abort",
]);

function shouldTellSenderSupervision(change: any): boolean {
  if (change?.supervisionChanged !== true) return false;
  const type = typeof change?.type === "string" ? change.type : "";
  return !SUPERVISION_TELL_SKIP_TYPES.has(type);
}

export class CenterActor extends StatefulActor<any> {
  private core: any = null;
  private settings: any = null;
  private settingsCache: any = null;
  private ready: Promise<any>;

  constructor(ctx: any, env: any) {
    super(ctx, env);
    this.settingsCache = createActorSettingsCache({
      read: (stats: any) => actorEnv(env, null, stats),
      initial: actorBaseSettings(env),
    });
    // Answer and webhook turns run on the settings already declared in the
    // actor's environment; missing secrets are filled in by a background read.
    this.settings = this.settingsCache.warm();
    this.ready = (async () => {
      const settings = this.settings;
      return withActorEnv(settings, async () => {
        const core = createCenterCore({
          backgroundInline: false,
          storage: ctx.storage,
          env: settings,
          historyStore: hostedHistoryStore({ env: settings }),
          onChange: (change: any) => {
            try {
              ctx.broadcast(JSON.stringify({ t: "wake", ...change }));
            } catch {
              /* no sockets is normal */
            }
            try {
              tellChangedStaff(this.env?.ROOMS ?? null, change);
            } catch {
              /* notice is best effort; polling stays the safety net */
            }
            try {
              if (shouldTellSenderSupervision(change)) tellSenderSupervision(this.env);
            } catch {
              /* the sweeper's alarm still catches up */
            }
          },
        });
        this.core = core;
        await core.ready();
        await this._armFromState();
        await this._announceSupervisionOnce(core);
        return core;
      });
    })();
    ctx.blockConcurrencyWhile(() => this.ready);
  }

  private async _run<T>(fn: (core: any, settings: any) => T | Promise<T>): Promise<T> {
    const settings = this.settingsCache.warm();
    this.settings = settings;
    await this.ready;
    const answer = await withActorEnv(settings, () => fn(this.core, settings));
    // The one Center actor border: no shared object may reach the Edge wire.
    return actorAnswer(answer);
  }

  async health(): Promise<any> {
    await this.ready;
    const settings = await this.settingsCache.get();
    this.settings = settings;
    const missing = actorConfigMissing(settings);
    let activeCalls = 0;
    try {
      const records: any = this.core?.read?.() ?? {};
      for (const [key, call] of Object.entries(records)) {
        if (!key.startsWith("call:") || !call || typeof call !== "object") continue;
        const row = call as any;
        if (row.ended_at || row.state === "ended" || row.state === "transferred") continue;
        activeCalls += 1;
      }
    } catch {
      activeCalls = 0;
    }
    const stats = this.settingsCache.stats();
    const secretRead = { ms: stats.ms, failures: stats.failures };
    return {
      ok: missing.length === 0,
      missing,
      activeCalls,
      secretRead,
      secretReadMs: stats.ms,
      secretReadFailures: stats.failures,
      lastSecretReadMs: stats.ms,
    };
  }

  // The constructor only loads state and arms the earliest stored deadline.
  // Due work runs in the alarm or an RPC turn, never inside the 30 s
  // blockConcurrencyWhile budget.
  private async _armFromState(): Promise<void> {
    try {
      const now = Date.now();
      // An evicted actor is re-activated with its stored alarm still armed;
      // keep it instead of resetting it to now + 1 s on every activation.
      const stored = await this.ctx.storage.getAlarm();
      if (stored !== null && stored !== undefined) {
        this.core?.noteStoredAlarm?.(Number(stored));
        return;
      }
      const nextAt = await this.core.wakeAt(now, { starting: true });
      if (nextAt === null) {
        await this.ctx.storage.deleteAlarm();
      } else {
        await this.ctx.storage.setAlarm(Number(nextAt));
      }
      this.core?.noteStoredAlarm?.(nextAt);
      await resetDurableAlarmBackoff(this.ctx.storage);
    } catch (error) {
      await this._armAfterAlarmFailure("center", error);
    }
  }

  private async _armAfterAlarmFailure(actor: string, error: any): Promise<void> {
    await durableAlarmFailure({
      actor,
      error,
      storage: this.ctx.storage,
      setAlarm: async (at: number) => {
        await this.ctx.storage.setAlarm(at);
        if (actor === "center") this.core?.noteStoredAlarm?.(at);
      },
      now: () => Date.now(),
    });
  }

  // Saved supervision work present when the Center starts gets one discovery
  // tell per stored marker, so idle hosts with no supervision add no turns.
  private async _announceSupervisionOnce(core: any): Promise<void> {
    try {
      if (typeof core?.hasSupervisionWork !== "function" || !core.hasSupervisionWork()) return;
      const hinted = await this.ctx.storage.get("__center_supervision_hint");
      if (hinted !== null && hinted !== undefined) return;
      await this.ctx.storage.put("__center_supervision_hint", true);
      tellSenderSupervision(this.env);
    } catch {
      /* a failed hint only delays the first sweep to the next change */
    }
  }

  private async _wakeSenderForWaitingRows(core: any, now: number): Promise<void> {
    const work = await core.work(now);
    if (!work?.hasCommands && !work?.hasHistory && !work?.hasBackground) return;
    // Tell the Sender without waiting: the Sender sets its own alarm one
    // second out only when none is stored, so its backoff is kept and the
    // Center turn never waits for a Sender turn (note 16).
    tellSenderEnsureAlarm(this.env);
  }

  async submit(event: any, sync: any = null): Promise<any> {
    return refusalValue(() => this._run((core) => core.submit(event, sync)));
  }

  async ask(name: string, args: any = {}): Promise<any> {
    return refusalValue(() => this._run((core) => core.ask(name, args)));
  }

  async background(now?: number): Promise<any> {
    return refusalValue(() => this._run((core) => core.background(now ?? Date.now())));
  }

  async backgroundResult(result: any, now?: number): Promise<any> {
    const out = await refusalValue(() => this._run((core) => core.backgroundResult(result ?? {}, now ?? Date.now())));
    if (out && Array.isArray(out.commandIds) && out.commandIds.length > 0) {
      // Tell only, never awaited: the Sender's own alarm still picks the rows up.
      tellSenderEnsureAlarm(this.env);
    }
    return out;
  }

  async press(args: any = {}): Promise<any> {
    return refusalValue(() => this._run((core) => core.press(args)));
  }

  async savePress(args: any = {}): Promise<any> {
    return refusalValue(() => this._run((core) => core.savePress(args)));
  }

  async due(now?: number): Promise<any> {
    return this._run((core) => core.due(now ?? Date.now()));
  }

  async runDue(now?: number): Promise<any> {
    return this._run((core) => core.runDue(now ?? Date.now()));
  }

  async beginSend(id: string, now?: number): Promise<any> {
    return this._run((core) => core.beginSend(id, now ?? Date.now()));
  }

  async markResult(id: string, outcome: any, now?: number): Promise<any> {
    return this._run((core) => core.markResult(id, outcome ?? {}, now ?? Date.now()));
  }

  async confirmSound(entries: any, sync: any = null): Promise<any> {
    return this._run((core) => core.confirmSound(entries, sync));
  }

  async changes(since = 0, epoch: any = null): Promise<any> {
    return this._run((core) => core.changes(since, epoch));
  }

  async work(now?: number): Promise<any> {
    return this._run((core) => core.work(now ?? Date.now()));
  }

  async resync(): Promise<any> {
    return this._run((core) => core.resync());
  }

  async alarm(): Promise<void> {
    try {
      await this._run(async (core) => {
        const now = Date.now();
        const result = await core.alarm(now);
        if (result.nextAt === null) {
          await this.ctx.storage.deleteAlarm();
        } else {
          await this.ctx.storage.setAlarm(Number(result.nextAt));
        }
        await this._wakeSenderForWaitingRows(core, now);
      });
      await resetDurableAlarmBackoff(this.ctx.storage);
    } catch (error) {
      await this._armAfterAlarmFailure("center", error);
    }
  }
}

export class SenderActor extends StatefulActor<any> {
  private sender: any = null;
  private recordingHook: any = null;
  private historyHook: any = null;
  private supervisionHook: any = null;
  private supervisionState: any = null;
  private supervisionSave: any = null;
  private backgroundHook: any = null;
  private settings: any = null;
  private settingsCache: any = null;

  constructor(ctx: any, env: any) {
    super(ctx, env);
    this.settingsCache = createActorSettingsCache({
      read: (stats: any) => actorEnv(env, null, stats),
      initial: actorBaseSettings(env),
    });
    this.settings = this.settingsCache.warm();
  }

  async hasAlarm(): Promise<boolean> {
    const at = await this.ctx.storage.getAlarm();
    return at !== null && at !== undefined;
  }

  // Tell-only: called by other parts without waiting. Arms the backstop one
  // second out only when no alarm is stored; an existing alarm (including a
  // backoff) is left untouched.
  async ensureAlarm(): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || existing === undefined) {
      await this.ctx.storage.setAlarm(Date.now() + 1000);
    }
  }

  private async _supervisionActorState(): Promise<any> {
    if (!this.supervisionState) {
      this.supervisionState = await readActorState(this.ctx.storage, "__sender_supervision", {
        dirty: false,
        knownWork: false,
        nextSweepAt: null,
        lastFullSweepAt: null,
      });
    }
    if (!this.supervisionSave) {
      this.supervisionSave = actorStateSaver(
        this.ctx.storage,
        "__sender_supervision",
        this.supervisionState,
      );
    }
    return this.supervisionState;
  }

  // Tell-only: the Center saw supervision work appear or change. Mark the
  // durable flag dirty and arm the alarm one second out at most; idle wakes
  // that find no dirty work never ask the Center.
  async noteSupervision(): Promise<void> {
    const state = await this._supervisionActorState();
    state.dirty = true;
    if (this.supervisionSave) await this.supervisionSave();
    const at = Date.now() + 1000;
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || existing === undefined || Number(existing) > at) {
      await this.ctx.storage.setAlarm(at);
    }
  }

  private async _run<T>(fn: (settings: any) => T | Promise<T>): Promise<T> {
    const settings = this.settingsCache.warm();
    this.settings = settings;
    const answer = await withActorEnv(settings, () => fn(settings));
    // The one Sender actor border: no shared object may reach the Edge wire.
    return actorAnswer(answer);
  }

  async health(): Promise<any> {
    const settings = await this.settingsCache.get();
    this.settings = settings;
    const missing = actorConfigMissing(settings);
    const stats = this.settingsCache.stats();
    const secretRead = { ms: stats.ms, failures: stats.failures };
    return {
      ok: missing.length === 0,
      missing,
      secretRead,
      secretReadMs: stats.ms,
      secretReadFailures: stats.failures,
      lastSecretReadMs: stats.ms,
    };
  }

  async senderCore(): Promise<any> {
    return this._run(async (settings) => {
      if (this.sender) return this.sender;
      const center = actorClient({
        from: "sender",
        to: "center",
        binding: this.env?.CENTER,
        name: CENTER_NAME,
      });
      const port = createSenderPort(center, { read: () => ({}) });
      const execute = async (row: any, now?: number) => {
        const deps = await center.ask("sendDeps", { callId: row.callId });
        const client = deps?.liveReady
          ? createTelnyxClient({ env: settings, copyUsage: deps?.copyUsage })
          : null;
        return executeSavedCommand(row, {
          env: settings,
          client,
          copyUsage: deps?.copyUsage,
          call: deps?.call ?? null,
          legs: deps?.legs ?? [],
          settings: deps?.settings ?? {},
          liveReady: Boolean(deps?.liveReady),
          knownNumbers: deps?.knownNumbers ?? [],
          rooms: this.env?.ROOMS ?? null,
          now: Number.isFinite(Number(now)) ? Number(now) : Date.now(),
        });
      };
      const historyStore = hostedHistoryStore({ env: settings });
      const historyWriter = historyStore
        ? createHistoryWriter({
            center: {
              submit: (event: any) => center.submit(event),
              ask: (name: string, args: any) => center.ask(name, args),
            },
            store: historyStore,
            clock: () => Date.now(),
          })
        : null;
      if (historyWriter && !this.historyHook) {
        const state = await readActorState(this.ctx.storage, "__sender_history", {
          pending: true,
          failures: 0,
          retryAt: null,
        });
        this.historyHook = durableHistoryHook({
          hook: createHistoryDueHook(historyWriter),
          writer: historyWriter,
          state,
          save: actorStateSaver(this.ctx.storage, "__sender_history", state),
        });
      }
      if (!this.supervisionHook) {
        const supervisionState = await this._supervisionActorState();
        const supervisionSweeper = createSupervisionSweeper({
          center: {
            submit: (event: any) => center.submit(event),
            ask: (name: string, args: any) => center.ask(name, args),
          },
          historyStore,
          probeSockets: relaySocketProbe({ env: settings, rooms: this.env?.ROOMS ?? null }),
          clock: () => Date.now(),
          state: supervisionState,
          saveState: this.supervisionSave,
        });
        const hook: any = (now: number) => supervisionSweeper.due(now);
        hook.hasWork = (now: number) => supervisionSweeper.hasWork(now);
        hook.nextAt = (now: number) => supervisionSweeper.nextAt(now);
        this.supervisionHook = hook;
      }
      if (!this.backgroundHook) {
        this.backgroundHook = createCenterBackgroundHook({
          center: port,
          env: settings,
          readRecords: async () => {
            const snapshot = await center.changes(0, null);
            return snapshot?.records ?? {};
          },
        });
      }
      if (!this.recordingHook) {
        const state = await readActorState(this.ctx.storage, "__sender_recording", {
          pending: false,
          failures: 0,
          retryAt: null,
          lastMinuteAt: null,
        });
        const raw = createRecordingDueHook({
          submit: (event: any) => center.submit(event),
          pendingRows: () => center.ask("recordingPendingRows", {}),
          env: () => settings,
          clock: () => Date.now(),
        });
        this.recordingHook = durableRecordingHook({
          hook: raw,
          state,
          save: actorStateSaver(this.ctx.storage, "__sender_recording", state),
        });
      }
      const arm = createSenderArm({
        getCenter: () => center,
        storage: this.ctx.storage,
        clock: () => Date.now(),
        getHistoryHook: () => this.historyHook,
        getRecordingHook: () => this.recordingHook,
        getSupervisionHook: () => this.supervisionHook,
      });
      this.sender = createSenderCore({
        center: port,
        execute,
        clock: () => Date.now(),
        dueHooks: [
          ...(this.historyHook ? [this.historyHook] : []),
          ...(this.supervisionHook ? [this.supervisionHook] : []),
          ...(settings?.DB ? [this.recordingHook] : []),
          ...(this.backgroundHook ? [this.backgroundHook] : []),
        ],
        defer: (row: any) =>
          senderDeferReason(row, settings, this.env?.ROOMS ?? null),
        arm,
      });
      return this.sender;
    });
  }

  private _centerClient(): any {
    return actorClient({
      from: "sender",
      to: "center",
      binding: this.env?.CENTER,
      name: CENTER_NAME,
    });
  }

  // Durable unsaved browser Answer press: stored here so an evicted Center
  // can still re-decide it from the saved offer with the whole press.
  async queueSavePress(payload: any = {}): Promise<any> {
    const now = Date.now();
    await queuePendingPress(this.ctx.storage, payload, now);
    this._runAndArm().catch(() => {});
    return { ok: true };
  }

  // Send now; the alarm is only the backstop for work left after this turn.
  // Wait for settings only while a needed secret is missing, so a secret that
  // appeared is seen on this look and its rows go out at once. Complete
  // settings refresh in the background (warm) without holding the send.
  private async _runAndArm(): Promise<void> {
    const cached = this.settingsCache.current();
    const missing = actorConfigMissing(cached).length > 0;
    const settings = missing
      ? await this.settingsCache.refresh(100)
      : this.settingsCache.warm();
    this.settings = settings;
    await withActorEnv(settings, async () => {
      const now = Date.now();
      let pendingAt: number | null = null;
      let droppedPending = false;
      const notifyPendingDropped = async (item: any) => {
        const agentId = String(item?.agentId ?? item?.event?.agentId ?? "");
        if (!agentId) return;
        try {
          await this._centerClient().submit({
            type: "call.answerNotSaved",
            agentId,
            callId: item?.callId ?? item?.event?.callId ?? null,
            internal: true,
          });
        } catch {
          /* the page also corrects from saved state */
        }
      };
      const logPendingDropped = (line: string) => {
        try {
          console.warn(line);
        } catch {
          /* logging never blocks the Sender */
        }
      };
      try {
        const flushed = await flushPendingPress({
          storage: this.ctx.storage,
          savePress: (payload: any) => this._centerClient().savePress(payload ?? {}),
          notify: notifyPendingDropped,
          log: logPendingDropped,
          now,
        });
        pendingAt = flushed?.at ?? null;
        droppedPending = flushed?.dropped === true;
      } catch {
        pendingAt = now + 1000;
      }
      // While the browser Answer press is still unsaved, no call command may
      // go out; only the save retry runs until the press is saved. After a
      // poison/aged press is dropped, commit that drop first and let the next
      // alarm resume commands instead of holding the drop open behind sends.
      if (pendingAt === null && !droppedPending) {
        const sender = await this.senderCore();
        await sender.runOnce(now);
      }
      if (pendingAt !== null) {
        const existing = await this.ctx.storage.getAlarm();
        if (existing === null || existing === undefined || Number(existing) > pendingAt) {
          await this.ctx.storage.setAlarm(pendingAt);
        }
      } else if (droppedPending) {
        await this.ctx.storage.setAlarm(now);
      }
    });
  }

  // Starts a run without waiting for a busy one: createSender's active Set
  // keeps overlapping runs from sending the same row twice. Save the backstop
  // alarm before returning so a stop right after kick still brings the row out.
  async kick(): Promise<void> {
    const now = Date.now();
    const at = now + 1000;
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || existing === undefined || Number(existing) > at) {
      await this.ctx.storage.setAlarm(at);
    }
    this._runAndArm().catch(() => {});
  }

  async alarm(): Promise<void> {
    try {
      await this._runAndArm();
      await resetDurableAlarmBackoff(this.ctx.storage);
    } catch (error) {
      await durableAlarmFailure({
        actor: "sender",
        error,
        storage: this.ctx.storage,
        setAlarm: (at: number) => this.ctx.storage.setAlarm(at),
        now: () => Date.now(),
      });
    }
  }
}

export { centerFetch };

export default {
  fetch: centerFetch,
};
