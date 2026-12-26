// Tiny background ticker for the browser softphone.
// Chrome slows page timers in hidden tabs to about once a minute, including
// the presence heartbeat and the workspace refresh. Timers in a dedicated
// worker keep their normal pace, so this worker posts a tick every 50 ms and
// lib/softphone-client/ticker.mjs schedules the softphone work from it.
const BASE_MS = 50;
let timer = null;

function start() {
  if (timer !== null) return;
  timer = setInterval(() => {
    self.postMessage({ t: "tick", at: Date.now() });
  }, BASE_MS);
}

function stop() {
  if (timer === null) return;
  clearInterval(timer);
  timer = null;
}

self.onmessage = (event) => {
  const data = event && event.data ? event.data : {};
  if (data.t === "stop") stop();
  else if (data.t === "start") start();
};

start();
