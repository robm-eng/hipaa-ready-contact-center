// Runs the sender until no due command rows remain. Used by demo simulation
// timers and test drivers that open the app without background loops.
export async function drainSender(app, now = Date.now(), { maxSteps = 200 } = {}) {
  let last = null;
  for (let step = 0; step < maxSteps; step += 1) {
    last = await app.sender.runOnce(now);
    const due = await app.center.due(now);
    if (last.rows === 0 && due.length === 0) return last;
  }
  throw new Error("sender drain did not settle");
}
