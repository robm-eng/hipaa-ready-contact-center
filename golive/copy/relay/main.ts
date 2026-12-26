// Test copy relay entry. Actor types belong to the whole account, so the copy
// declares its own type names and extends the shared relay classes here with
// the same ROOMS, CENTER and SENDER bindings.
import relayDefault, {
  RelayRoomActor,
  BaseCenterActor,
  BaseSenderActor,
  centerFetch,
} from "../../../relay/src/index.ts";

export class CopyAudioRelay extends RelayRoomActor {}
export class CopyCenterActor extends BaseCenterActor {}
export class CopySenderActor extends BaseSenderActor {}

export { centerFetch };
export default relayDefault;
