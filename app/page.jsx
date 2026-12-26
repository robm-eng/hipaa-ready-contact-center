import Workspace from "../components/workspace/Workspace";
import AccessGate from "../components/access/AccessGate";
import { personLoginEnabled } from "../lib/access.mjs";

export const dynamic = "force-dynamic";

export default function Page() {
  return personLoginEnabled() ? <AccessGate /> : <Workspace />;
}
