import { notFound } from "next/navigation";
import Preview from "../../components/preview/Preview";
import { hiddenOnLiveSite } from "../../lib/mode.mjs";

export const dynamic = "force-dynamic";
export const metadata = { title: "Design preview · Contact Center" };

// Design reference for features that have no backend yet. Never shipped: it is
// a 404 on a live site.
export default function Page() {
  if (hiddenOnLiveSite()) notFound();
  return <Preview />;
}
