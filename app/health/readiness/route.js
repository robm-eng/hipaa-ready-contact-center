import { databaseInfo, migrationFiles, sql } from "../../../lib/db.mjs";
import { telnyxConfig } from "../../../lib/mode.mjs";

export const dynamic = "force-dynamic";

const READINESS_DB_TIMEOUT_MS = 10_000;

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("readiness_db_timeout")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// D24: readiness reflects real storage and configuration health. A memory
// database is never ready in production / hosted environments. The default
// probe stays synchronous so the platform startup probe cannot block on the
// database actor; pass ?deep=1 to include the applied-migration check.
export async function GET(request) {
  const deep = request?.url ? new URL(request.url).searchParams.get("deep") === "1" : true;
  const checks = {};
  let ok = true;
  const fail = (name, detail) => {
    ok = false;
    checks[name] = {
      ok: false,
      ...(detail && typeof detail === "object" ? detail : { detail }),
    };
  };
  const pass = (name, detail) => {
    checks[name] = { ok: true, detail };
  };

  try {
    const info = databaseInfo();
    if (info.durable) pass("storage", { kind: info.kind, writable: info.writable, path: info.path });
    else fail("storage", { kind: info.kind, reason: "storage_not_durable" });
    if (!info.writable) fail("storage_writable", { reason: "storage_not_writable" });
    else pass("storage_writable", true);
  } catch (error) {
    console.error("readiness_storage_check_failed", { message: error?.message || "storage_error" });
    fail("storage", error.message || "storage_error");
  }

  if (deep) {
    try {
      const rows = await withTimeout(
        sql("select name from schema_migrations order by name"),
        READINESS_DB_TIMEOUT_MS,
      );
      const names = new Set(rows.map((row) => row.name));
      // Compare by file name against this release's own migrations. A database
      // may also hold rows from older or renamed files; those do not matter.
      const files = await migrationFiles();
      const missing = files.filter((name) => !names.has(name));
      const detail = { missing, missingCount: missing.length, releaseFiles: files.length };
      if (missing.length > 0) {
        console.error("readiness_migrations_missing", { missing });
        fail("migrations", { detail });
      } else {
        pass("migrations", detail);
      }
    } catch (error) {
      console.error("readiness_migrations_check_failed", { message: error?.message || "migrations_unreadable" });
      fail("migrations", error.message || "migrations_unreadable");
    }
  }

  const config = telnyxConfig();
  if (!config.live) {
    pass("config", { mode: "demo" });
  } else if (!config.signatureEnforced) {
    fail("config", { reason: "public_key_missing" });
  } else {
    pass("config", { mode: "live", signatureEnforced: true });
  }

  return Response.json(
    {
      ok,
      status: ok ? "ready" : "not_ready",
      service: "telnyx-voice-contact-center",
      checks,
    },
    { status: ok ? 200 : 503 },
  );
}
