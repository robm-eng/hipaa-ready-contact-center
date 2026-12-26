// cc-audio-relay: Telnyx Edge function + StatefulActor per call room.
// Contract: softphone/CONTRACT.md (ccv1). Media streaming only; no WebRTC.
import { StatefulActor } from "@telnyx/edge-runtime";
// @ts-ignore plain ESM modules shared with the local Node proof host and tests
import { RelayRoom, createEdgeHandler, json } from "./relay.mjs";
// @ts-ignore plain ESM module shared with node tests
import { createConfigCache, readRelayConfig } from "./config-cache.mjs";
// @ts-ignore plain ESM build commit stamped by release packing
import { RELAY_BUILD_VERSION } from "./build-version.mjs";
// @ts-ignore plain ESM shared with the Center actors and local Node proof
import { actorAnswer, unshareAnswer } from "../../lib/center/edge/wire.mjs";
import { CenterActor, SenderActor, centerFetch } from "../../lib/center/edge/center-actor.ts";

export { CenterActor, SenderActor };
// Neutral aliases so a copy relay main can extend these classes without
// naming the live actor types in its own files.
export { CenterActor as BaseCenterActor, SenderActor as BaseSenderActor };

// The cache is used only by fetch(), which authenticates every request before
// the room is called. Actor rooms start with no secret read at all.
const configCache = createConfigCache({
  read: (env: any) => readRelayConfig(env),
});

const handleFetch = createEdgeHandler({
  getConfig: (env: any) => configCache.get(env),
});

export class AudioRelay extends StatefulActor {
  private room: any = null;
  private roomPromise: Promise<any> | null = null;
  private saveRunning = false;
  private pendingSave: unknown = null;
  private warnedSave = false;

  // Keep at most one storage write in flight; newer full-room snapshots
  // replace the waiting one. Requests, presses, stats and sound frames never
  // wait on storage.
  _enqueueSave(snapshot: unknown): void {
    this.pendingSave = snapshot;
    if (this.saveRunning) return;
    this.saveRunning = true;
    void this._drainSaves();
  }

  async _drainSaves(): Promise<void> {
    try {
      while (this.pendingSave !== null) {
        const snapshot = unshareAnswer(this.pendingSave);
        this.pendingSave = null;
        try {
          await this.ctx.storage.put("room", snapshot);
        } catch {
          // Never log stored values; room state carries staff names.
          if (!this.warnedSave) {
            this.warnedSave = true;
            console.warn("[cc-audio-relay] state_save_failed");
          }
        }
      }
    } finally {
      this.saveRunning = false;
      if (this.pendingSave !== null) {
        this.saveRunning = true;
        void this._drainSaves();
      }
    }
  }

  private _room(): Promise<any> {
    if (this.room) return Promise.resolve(this.room);
    if (!this.roomPromise) {
      this.roomPromise = (async () => {
        let restored: any = null;
        try {
          restored = (await this.ctx.storage.get("room")) ?? null;
        } catch {
          restored = null;
        }
        let restoredOnce = restored;
        const room = new RelayRoom(this.ctx, {
          log: (m: string) => console.log("[cc-audio-relay] " + m),
          getConfig: () => configCache.get(this.env),
          loadState: (roomId: string) => {
            const snapshot = restoredOnce;
            if (!snapshot || typeof snapshot !== "object") return null;
            if (snapshot.roomId && snapshot.roomId !== roomId) return null;
            restoredOnce = null;
            return snapshot;
          },
          saveState: (_roomId: string, snapshot: unknown) => this._enqueueSave(snapshot),
        });
        this.room = room;
        return room;
      })();
    }
    return this.roomPromise;
  }

  async reserveJti(jti: string, exp: number): Promise<{ ok: boolean; reason?: string }> {
    return actorAnswer(await (await this._room()).reserveJti(jti, exp));
  }

  async applyControl(body: unknown): Promise<any> {
    return actorAnswer(await (await this._room()).applyControl(body));
  }

  async stats(): Promise<any> {
    return actorAnswer(await (await this._room()).stats());
  }

  async notifyChanged(): Promise<any> {
    return actorAnswer(await (await this._room()).notifyChanged());
  }

  async webSocket(ws: any, req: Request): Promise<void> {
    return (await this._room()).webSocket(ws, req);
  }
}

export default {
  async fetch(req: Request, env: any): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (path === "/submit" || path === "/press" || path === "/ask" || path === "/changes") {
      return centerFetch(req, env);
    }
    if (req.method === "GET" && path === "/health") {
      // Ask the same front that serves /submit for the function, Center and
      // Sender settings, and add the relay's own two secrets and site URL.
      const [cfg, centerRes] = await Promise.all([configCache.get(env), centerFetch(req, env)]);
      let body: any = {};
      try {
        body = await centerRes.json();
      } catch {
        body = { ok: false, name: "cc-center", error: "bad_health_json" };
      }
      const relayMissing: string[] = [];
      if (!cfg.secret) relayMissing.push("SOFTPHONE_RELAY_SECRET");
      if (!cfg.pub) relayMissing.push("TELNYX_PUBLIC_KEY");
      if (!cfg.appUrl) relayMissing.push("APP_PUBLIC_URL");
      const centerMissing = Array.isArray(body?.missing) ? body.missing.map(String) : [];
      const missing = [...new Set([...centerMissing, ...relayMissing])].sort();
      const ok = body?.ok === true && relayMissing.length === 0;
      return json(
        {
          ...(body && typeof body === "object" ? body : {}),
          ok,
          name: "cc-audio-relay",
          relayVersion: RELAY_BUILD_VERSION,
          missing,
          relay: { ok: relayMissing.length === 0, missing: relayMissing },
        },
        ok ? 200 : 503,
      );
    }
    return handleFetch(req, env);
  },
};

export { AudioRelay as RelayRoomActor };
