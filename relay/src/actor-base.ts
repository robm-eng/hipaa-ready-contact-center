// Shared Edge actor base class. Keeping this import in relay/src lets the
// @telnyx/edge-runtime package resolve from relay/node_modules for Node tests
// that load lib/center/edge/center-actor.ts through relay/src/index.ts.
// @ts-ignore edge runtime package
export { StatefulActor } from "@telnyx/edge-runtime";
