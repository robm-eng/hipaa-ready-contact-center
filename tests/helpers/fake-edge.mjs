// A fake of the Edge database door, with a delay per request and one request at
// a time, so tests can see what waits for the database.
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import {
  assertNoSqlTransactionControl,
  assertSqlBindings,
  enableSqlForeignKeys,
} from "../../lib/center/edge/sql-rules.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startFakeEdge({ delayFor = () => 0 } = {}) {
  const db = new DatabaseSync(":memory:");
  enableSqlForeignKeys(db);
  let failNextQueryPattern = null;
  const rpcLog = [];
  let laneTail = Promise.resolve();
  const enqueueLane = (fn) => {
    const run = laneTail.then(fn, fn);
    laneTail = run.catch(() => {});
    return run;
  };
  const server = createServer(async (req, res) => {
    const receivedAt = performance.now();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      body = null;
    }
    const rpc = body?.json?.[0];
    const kind = rpc?.kind ?? "unknown";
    const sqlText = String(rpc?.sql ?? "");
    const statements = kind === "batch" ? rpc?.statements ?? [] : [];
    const send = (result) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ json: [result] }));
    };
    await enqueueLane(async () => {
      const entry = {
        kind,
        sql: sqlText,
        statements: statements.map((item) => item.sql),
        receivedAt,
        startedAt: performance.now(),
        finishedAt: 0,
      };
      rpcLog.push(entry);
      try {
        const delay = delayFor(rpc, entry);
        if (delay > 0) await sleep(delay);
        if (!rpc) throw new Error("missing rpc");
        if (kind === "query") {
          if (failNextQueryPattern && failNextQueryPattern.test(sqlText)) {
            failNextQueryPattern = null;
            throw new Error("simulated query failure");
          }
          assertNoSqlTransactionControl(rpc.sql);
          assertSqlBindings(rpc.params ?? []);
          const statement = db.prepare(rpc.sql);
          const results = statement.all(...(rpc.params ?? []));
          send({ results, meta: { changes: 0 } });
        } else if (kind === "batch") {
          for (const statement of statements) {
            assertNoSqlTransactionControl(statement.sql);
            assertSqlBindings(statement.params ?? []);
          }
          db.exec("begin immediate");
          try {
            const batch = statements.map((statement) => {
              const prepared = db.prepare(statement.sql);
              const before = Number(db.prepare("select total_changes() as c").get().c);
              let results = [];
              if (prepared.columns().length > 0) {
                results = prepared.all(...(statement.params ?? []));
              } else {
                prepared.run(...(statement.params ?? []));
              }
              const after = Number(db.prepare("select total_changes() as c").get().c);
              return { results, meta: { changes: after - before } };
            });
            db.exec("commit");
            send({ batch });
          } catch (error) {
            try {
              db.exec("rollback");
            } catch {
              // ignore rollback failure
            }
            throw error;
          }
        } else if (kind === "exec") {
          assertNoSqlTransactionControl(rpc.sql);
          if (rpc.params !== undefined) assertSqlBindings(rpc.params ?? []);
          db.exec(rpc.sql);
          send({ count: 1, duration: 0 });
        } else {
          throw new Error(`unknown rpc kind: ${rpc.kind}`);
        }
      } catch (error) {
        send({ error: String(error?.message ?? error).slice(0, 200) });
      } finally {
        entry.finishedAt = performance.now();
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        db,
        rpcLog,
        url: `http://127.0.0.1:${port}`,
        failNextQueryMatching(pattern) {
          failNextQueryPattern = pattern instanceof RegExp ? pattern : new RegExp(pattern);
        },
        clearLog() {
          rpcLog.length = 0;
        },
        async close() {
          await new Promise((done) => server.close(done));
          db.close();
        },
      });
    });
  });
}

export async function withFakeEdge(options, run) {
  if (typeof options === "function") {
    run = options;
    options = {};
  }
  const fake = await startFakeEdge(options);
  const previous = {
    bindings: process.env.TELNYX_RUNTIME_BINDINGS,
    router: process.env.EC_SQLDB_ROUTER_URL,
    key: process.env.TELNYX_API_KEY,
    publicKey: process.env.TELNYX_PUBLIC_KEY,
  };
  process.env.TELNYX_RUNTIME_BINDINGS = JSON.stringify([
    {
      type: "sqldb",
      binding: "DB",
      namespace_id: `review-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      actor_type: "telnyx_sqldb",
    },
  ]);
  process.env.EC_SQLDB_ROUTER_URL = fake.url;
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_PUBLIC_KEY;
  try {
    await run(fake);
  } finally {
    for (const [name, value] of [
      ["TELNYX_RUNTIME_BINDINGS", previous.bindings],
      ["EC_SQLDB_ROUTER_URL", previous.router],
      ["TELNYX_API_KEY", previous.key],
      ["TELNYX_PUBLIC_KEY", previous.publicKey],
    ]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fake.close();
  }
}
