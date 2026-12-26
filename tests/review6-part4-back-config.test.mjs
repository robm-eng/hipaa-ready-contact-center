import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createLocalAdapter, runChangeover } from "../scripts/changeover.mjs";
import { runChangeoverBack } from "../scripts/changeover-back.mjs";
import { cleanupDir, createOldDatabase, FIXTURE_NOW, tempDir } from "./changeover-fixture.mjs";

const AS_OF = new Date(FIXTURE_NOW).toISOString();

test("review6 part 4: way back following RUNBOOK D.4 carries new-version settings, endpoints and routes to the remote old tables", async () => {
  const dir = tempDir("review6-p4-config-");
  const localPath = join(dir, "live-after.sqlite");
  const remotePath = join(dir, "remote.sqlite");
  try {
    createOldDatabase(localPath);
    const applied = createLocalAdapter(localPath);
    await runChangeover({ adapter: applied, apply: true, asOf: AS_OF });
    await applied.close();
    copyFileSync(localPath, remotePath); // remote old tables before any new-version edits

    const adapter = createLocalAdapter(localPath);
    try {
      const records = Object.fromEntries(
        (await adapter.query("select key, value from center_records order by key")).map((row) => [
          row.key,
          JSON.parse(row.value),
        ]),
      );
      records.settings = {
        ...records.settings,
        agentEndpoint: "+14155550111",
        autoRing: true,
        fromNumber: "+14155550100",
      };
      const routeKey = Object.keys(records).find((key) => key.startsWith("route:"));
      records[routeKey] = {
        ...records[routeKey],
        label: "Changed label",
        greeting: "Changed greeting.",
        default_queue: "q_referral",
        queue_map: { 1: "q_referral", 2: "q_intake" },
      };
      records["route:+12028675398"] = {
        ...records[routeKey],
        phone_number: "+12028675398",
        label: "New route",
      };
      records["agent:agt_luis"] = {
        ...records["agent:agt_luis"],
        endpoint_type: "pstn",
        pstn_endpoint: "+14155550112",
        endpoint_value: "+14155550112",
      };
      await adapter.batch(
        Object.entries(records).map(([key, value]) => ({
          sql: "insert into center_records (key, value, updated_at) values (?, ?, now()) on conflict(key) do update set value = excluded.value",
          params: [key, JSON.stringify(value)],
        })),
      );

      const patchPath = join(dir, "old-tables-patch.sql");
      const report = await runChangeoverBack({ adapter, apply: true, patchPath });
      assert.equal(report.ok, true);
      assert.equal(report.patch?.path, patchPath);
      assert.equal(report.patch?.verified, true);
      assert.equal(report.changes.config.runtimeConfig, 1);
      assert.equal(report.changes.config.telnyxSettings, 1);
      assert.equal(report.changes.config.agentEndpoints, 1);
      assert.ok(report.changes.config.numberRoutes >= 2);

      // RUNBOOK D.4 remote patch is the one .sql file changeover-back wrote
      // and read back; it carries every old table that differs, including
      // settings, staff endpoints, number routes and runtime_config.
      // (The original review test hand-copied only four tables, which could
      // never carry config; replaced with the real generated patch.)
      const localDb = new DatabaseSync(localPath);
      const remoteDb = new DatabaseSync(remotePath);
      try {
        // Recording rows written since the switch live in new tables and must stay.
        // The remote copy came from localPath after changeover, which already
        // has the new-schema recording tables; replace them with stand-ins to
        // prove the old-tables patch neither drops nor rewrites them.
        remoteDb.exec(
          "drop table if exists call_recordings; drop table if exists recording_settings; create table call_recordings (id text primary key, call_id text, note text); create table recording_settings (id text primary key, retention_days integer); insert into call_recordings values ('rec_after_1', 'call_x', 'kept'); insert into recording_settings values ('main', 30);",
        );
        remoteDb.exec(readFileSync(patchPath, "utf8"));
        assert.equal(
          remoteDb.prepare("select note from call_recordings where id = 'rec_after_1'").get()?.note,
          "kept",
          "recording rows written since the switch stay",
        );
        assert.equal(
          remoteDb.prepare("select retention_days from recording_settings where id = 'main'").get()?.retention_days,
          30,
        );

        const remoteSettings = remoteDb
          .prepare("select connection_id, from_number, agent_endpoint, auto_ring from telnyx_settings where id = 'main'")
          .get();
        assert.equal(remoteSettings.agent_endpoint, "+14155550111");
        assert.equal(remoteSettings.from_number, "+14155550100");
        assert.equal(remoteSettings.auto_ring, 1);

        const remoteEndpoint = remoteDb
          .prepare("select endpoint_type, endpoint_value from agent_endpoints where agent_id = 'agt_luis'")
          .get();
        assert.equal(remoteEndpoint.endpoint_value, "+14155550112");

        const remoteRoutes = Object.fromEntries(
          remoteDb
            .prepare("select phone_number, label, default_queue from number_routes order by phone_number")
            .all()
            .map((row) => [row.phone_number, row]),
        );
        assert.equal(remoteRoutes["+12028675300"].default_queue, "q_referral");
        assert.equal(remoteRoutes["+12028675300"].label, "Changed label");
        assert.equal(remoteRoutes["+12028675398"]?.label, "New route");

        const localConfig = JSON.parse(
          localDb.prepare("select data from runtime_config where id = 'main'").get().data,
        );
        const remoteConfig = JSON.parse(
          remoteDb.prepare("select data from runtime_config where id = 'main'").get().data,
        );
        assert.deepEqual(remoteConfig, localConfig);
      } finally {
        remoteDb.close();
        localDb.close();
      }
    } finally {
      await adapter.close();
    }
  } finally {
    cleanupDir(dir);
  }
});
