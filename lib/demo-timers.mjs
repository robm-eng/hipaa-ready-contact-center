// Demo-mode timers for faxes and messages. Kept in one plain place so tests
// can clear them between runs.
const store = globalThis;
store.ccDemoTimers ??= new Map();

export function setDemoTimer(key, timer) {
  store.ccDemoTimers.set(key, timer);
}

export function clearDemoTimers() {
  for (const timer of store.ccDemoTimers.values()) clearTimeout(timer);
  store.ccDemoTimers.clear();
}
