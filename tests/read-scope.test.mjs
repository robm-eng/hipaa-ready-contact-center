import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";

const { sql } = await import("../lib/db.mjs");
const { ensureRuntime, resetRuntimeForTests } = await import("./helpers/center-harness.mjs");
const { ensureStarted } = await import("../lib/startup.mjs");
const { signedInUser, viewerFor } = await import("./helpers/person.mjs");
const { readScope } = await import("../lib/read-scope.mjs");

test("agents read only their own message threads and patient records", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  await ensureStarted();
  try {
    await sql("delete from messages").catch(() => {});
    await sql("delete from message_threads").catch(() => {});
    await sql(
      `insert into message_threads (id, kind, title, contact_number, assigned_to)
       values ('thr_luis_clin', 'clinician', 'Luis thread', '+14155550181', 'agt_luis')`,
    );
    await sql(
      `insert into message_threads (id, kind, title, contact_number, assigned_to)
       values ('thr_unassigned_clin', 'clinician', 'Unassigned thread', '+14155550182', null)`,
    );
    await sql(
      `insert into message_threads (id, kind, title, contact_number, patient_id, assigned_to)
       values ('thr_maya_pat', 'patient', 'Maya patient', '+14155550184', 'pat_thompson', 'agt_maya')`,
    );
    await sql(
      `insert into message_threads (id, kind, title, contact_number, patient_id, assigned_to)
       values ('thr_luis_pat', 'patient', 'Luis patient', '+14155550185', 'pat_morgan', 'agt_luis')`,
    );

    const maya = await signedInUser({
      username: "scope.maya",
      role: "agent",
      staffId: "agt_maya",
    });
    const luis = await signedInUser({
      username: "scope.luis",
      role: "agent",
      staffId: "agt_luis",
    });
    const admin = await signedInUser({ username: "scope.admin", role: "admin" });

    const mayaScope = readScope(await viewerFor({ username: "scope.maya", role: "agent", staffId: "agt_maya" }));
    const luisScope = readScope(await viewerFor({ username: "scope.luis", role: "agent", staffId: "agt_luis" }));
    const adminScope = readScope(await viewerFor({ username: "scope.admin", role: "admin" }));

    assert.equal(mayaScope.threadVisible({ assigned_to: "agt_maya" }), true);
    assert.equal(mayaScope.threadVisible({ assigned_to: "agt_luis" }), false);
    assert.equal(luisScope.threadVisible({ assigned_to: "agt_luis" }), true);
    assert.equal(adminScope.threadVisible({ assigned_to: "agt_luis" }), true);

    const mayaThreads = await sql("select id, assigned_to, patient_id from message_threads");
    assert.deepEqual(
      mayaThreads.filter((thread) => mayaScope.threadVisible(thread)).map((thread) => thread.id).sort(),
      ["thr_maya_pat"],
    );
    assert.deepEqual(
      luisThreadsIds(mayaThreads, luisScope),
      ["thr_luis_clin", "thr_luis_pat"],
    );

    const thompson = { id: "pat_thompson" };
    const morgan = { id: "pat_morgan" };
    assert.equal(mayaScope.patientVisible(thompson, mayaThreads), true);
    assert.equal(mayaScope.patientVisible(morgan, mayaThreads), false);
    assert.equal(luisScope.patientVisible(morgan, mayaThreads), true);
    assert.equal(adminScope.patientVisible(morgan, mayaThreads), true);
  } finally {
    await resetRuntimeForTests();
  }
});

function luisThreadsIds(threads, scope) {
  return threads
    .filter((thread) => scope.threadVisible(thread))
    .map((thread) => thread.id)
    .sort();
}
