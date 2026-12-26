import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";

const { sql } = await import("../lib/db.mjs");
const { ensureRuntime, resetRuntimeForTests } = await import("./helpers/center-harness.mjs");
const { ensureStarted } = await import("../lib/startup.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const { GET: faxesGET } = await import("../app/api/faxes/route.js");
const { GET: faxMediaGET } = await import("../app/api/faxes/[id]/media/route.js");
const { GET: messagesGET } = await import("../app/api/messages/route.js");
const { GET: patientGET } = await import("../app/api/patient-messages/route.js");

function req(path, cookie) {
  return new Request(`http://127.0.0.1:3100${path}`, {
    headers: { host: "127.0.0.1:3100", ...(cookie ? { cookie } : {}) },
  });
}

test("agents read only their own faxes, media, message threads and patient records; unassigned faxes stay in the list", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  await ensureStarted();
  try {
    await sql("delete from referral_faxes").catch(() => {});
    await sql("delete from messages").catch(() => {});
    await sql("delete from message_threads").catch(() => {});
    const { seedFaxes, invalidateFaxesCache } = await import("../lib/fax-store.mjs");
    invalidateFaxesCache();
    await seedFaxes();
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

    const mayaFaxesRes = await faxesGET(req("/api/faxes", maya.cookie));
    assert.equal(mayaFaxesRes.status, 200);
    const mayaFaxes = (await mayaFaxesRes.json()).faxes.map((fax) => fax.id);
    assert.ok(mayaFaxes.includes("fax_demo_1"), "unassigned fax stays in the agent list");
    assert.ok(mayaFaxes.includes("fax_demo_3"), "second unassigned fax stays in the agent list");
    assert.equal(mayaFaxes.includes("fax_demo_2"), false, "colleague fax is hidden");

    const luisFaxes = (await (await faxesGET(req("/api/faxes", luis.cookie))).json()).faxes;
    assert.ok(luisFaxes.some((fax) => fax.id === "fax_demo_2"));
    assert.ok(luisFaxes.some((fax) => fax.id === "fax_demo_1"));

    const adminFaxes = (await (await faxesGET(req("/api/faxes", admin.cookie))).json()).faxes;
    assert.equal(adminFaxes.length >= 3, true);

    const mayaUnassignedMedia = await faxMediaGET(req("/api/faxes/fax_demo_1/media", maya.cookie), {
      params: Promise.resolve({ id: "fax_demo_1" }),
    });
    assert.equal(mayaUnassignedMedia.status, 200, "agents can open unassigned fax media to take it");
    const mayaLuisMedia = await faxMediaGET(req("/api/faxes/fax_demo_2/media", maya.cookie), {
      params: Promise.resolve({ id: "fax_demo_2" }),
    });
    assert.equal(mayaLuisMedia.status, 404, "out-of-scope fax media is 404");
    const luisMedia = await faxMediaGET(req("/api/faxes/fax_demo_2/media", luis.cookie), {
      params: Promise.resolve({ id: "fax_demo_2" }),
    });
    assert.equal(luisMedia.status, 200);

    const mayaThreads = (await (
      await messagesGET(req("/api/messages?kind=clinician", maya.cookie))
    ).json()).threads;
    assert.equal(mayaThreads.length, 0, "agent sees no colleague or unassigned threads");
    const luisThreads = (await (
      await messagesGET(req("/api/messages?kind=clinician", luis.cookie))
    ).json()).threads;
    assert.deepEqual(luisThreads.map((thread) => thread.id), ["thr_luis_clin"]);
    const mayaThreadRead = await messagesGET(
      req("/api/messages?threadId=thr_luis_clin", maya.cookie),
    );
    assert.equal(mayaThreadRead.status, 404);
    const luisThreadRead = await messagesGET(
      req("/api/messages?threadId=thr_luis_clin", luis.cookie),
    );
    assert.equal(luisThreadRead.status, 200);

    const mayaPatients = await (
      await patientGET(req("/api/patient-messages", maya.cookie))
    ).json();
    assert.deepEqual(mayaPatients.patients.map((patient) => patient.id), ["pat_thompson"]);
    assert.deepEqual(mayaPatients.threads.map((thread) => thread.id), ["thr_maya_pat"]);
    const luisPatients = await (
      await patientGET(req("/api/patient-messages", luis.cookie))
    ).json();
    assert.deepEqual(luisPatients.patients.map((patient) => patient.id), ["pat_morgan"]);
    const adminPatients = await (
      await patientGET(req("/api/patient-messages", admin.cookie))
    ).json();
    assert.equal(adminPatients.patients.length, 3);
    assert.equal(adminPatients.threads.length, 2);

    const mayaOtherPatientThread = await patientGET(
      req("/api/patient-messages?threadId=thr_luis_pat", maya.cookie),
    );
    assert.equal(mayaOtherPatientThread.status, 404);
    const mayaOwnPatientThread = await patientGET(
      req("/api/patient-messages?threadId=thr_maya_pat", maya.cookie),
    );
    assert.equal(mayaOwnPatientThread.status, 200);
  } finally {
    await resetRuntimeForTests();
  }
});
