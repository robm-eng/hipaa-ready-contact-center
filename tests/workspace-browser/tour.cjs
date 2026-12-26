const { open, origin, shot, getState } = require("./browser.cjs");
const assert = require("node:assert/strict");
(async () => {
  const { p, b } = await open();
  try {
    const data = await getState(p);
    const s = data.snapshot;
    const stamp = (m) => new Date(Date.now() - m * 1000).toISOString();
    const contact = s.contacts[0];
    const caller = {
      id: "fixture1",
      direction: "inbound",
      caller_label: contact.label,
      caller_number: contact.number,
      contact_id: contact.id,
      reason: "Needs help scheduling a follow-up",
      skill: "intake",
      queue_id: "q_intake",
      created_at: stamp(156),
      connected_at: stamp(133),
      agent_id: "agt_maya",
      state: "bridged",
    };
    const second = {
      id: "fixture2",
      direction: "inbound",
      caller_label: "Taylor Reed",
      caller_number: "+14155550184",
      queue_id: "q_referral",
      skill: "referral",
      state: "queued",
      offered_agent_id: "agt_luis",
      created_at: stamp(47),
    };
    const third = {
      id: "fixture3",
      direction: "inbound",
      caller_label: "Morgan Lane",
      caller_number: "+14155550186",
      queue_id: "q_triage",
      skill: "triage",
      state: "queued",
      offered_agent_id: "agt_priya",
      created_at: stamp(23),
    };
    s.calls = [
      third,
      second,
      caller,
      {
        ...caller,
        id: "prior",
        state: "ended",
        disposition: "Follow-up needed",
        created_at: stamp(7200),
        connected_at: stamp(7180),
        ended_at: stamp(7100),
      },
    ];
    s.agents[0].status = "Busy";
    s.queuesView.forEach((q, i) => {
      q.waiting = i ? 1 : 0;
      q.active = i ? 0 : 1;
      q.longest_wait_seconds = [0, 47, 23][i];
      q.busy_agents = i === 2 ? 0 : 1;
      q.available_agents = [2, 1, 1][i];
    });
    s.callbacks = [
      {
        name: "Jamie Chen",
        reason: "Requested a return call",
        phone: "+14155550187",
        status: "pending",
        id: "fixture",
      },
    ];
    await p.route("**/api/state", (r) => r.fulfill({ json: data }));
    await p.goto(origin);
    await p
      .getByRole("textbox", { name: "Notes" })
      .fill("Confirmed the preferred time. Follow up on Friday.");
    await p.mouse.move(0, 0);
    await shot(p, "tour/interaction");
    await p.setViewportSize({ width: 390, height: 844 });
    await shot(p, "tour/mobile");
    await p.setViewportSize({ width: 1440, height: 900 });
    const nav = async (t) => {
      await p.locator("nav").getByText(t, { exact: true }).click();
      await p.mouse.move(0, 0);
      await p.waitForTimeout(200);
    };
    await nav("Supervisor");
    await shot(p, "tour/operations");
    await p.getByRole("button", { name: /^Waiting/ }).click();
    assert.equal(await p.locator(".record").count(), 2);
    await p.getByRole("button", { name: /^Billing/ }).click();
    assert.equal(await p.locator(".record").count(), 1);
    await p.getByLabel("Theme", { exact: true }).selectOption("dark");
    await shot(p, "tour/triage");
    await nav("My work");
    await shot(p, "tour/dark");
    await p.getByLabel("Theme", { exact: true }).selectOption("light");
    await nav("History");
    await p.locator(".record summary").first().click();
    await shot(p, "tour/history");
    console.log("fixture counts and drilldowns pass");
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
