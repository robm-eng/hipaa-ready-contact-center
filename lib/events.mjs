const cache = globalThis;

function bus() {
  cache.sseBus ??= { listeners: new Set() };
  return cache.sseBus;
}

export function subscribe(listener) {
  bus().listeners.add(listener);
  return () => bus().listeners.delete(listener);
}

export function publish(event) {
  const payload = { ...event, at: new Date().toISOString() };
  for (const listener of bus().listeners) {
    try {
      listener(payload);
    } catch {
      // A dropped desktop connection must not break call control.
    }
  }
  return payload;
}
