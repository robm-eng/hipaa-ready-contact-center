// Hands other work a turn with setImmediate once a report slice has run 4 ms.
import { setImmediate as yieldToOtherWork } from "node:timers";

const SLICE_MS = 4;

export function createYielder() {
  let last = performance.now();
  return function sliceDue(force = false) {
    if (!force && performance.now() - last < SLICE_MS) return null;
    return new Promise((resolve) => {
      yieldToOtherWork(() => {
        last = performance.now();
        resolve();
      });
    });
  };
}
