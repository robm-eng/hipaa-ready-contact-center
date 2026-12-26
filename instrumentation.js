// Next compiles instrumentation.js for both Edge and Node. Keep the Node-only
// checks (node:crypto) inside an exclusive branch so the Edge bundle never
// loads them. See node_modules/next/dist/docs/app/api-reference/file-conventions/instrumentation.md.
export function register() {
  if (process.env.NEXT_RUNTIME === "edge") {
    return;
  } else {
    require("./instrumentation-node.mjs").registerNode(process.env);
  }
}
