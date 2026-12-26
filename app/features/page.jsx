import { notFound } from "next/navigation";
import FeatureConsole from "../../components/FeatureConsole";
import { hiddenOnLiveSite } from "../../lib/mode.mjs";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Feature console · Contact Center",
  description: "Optional contact-center features, off by default behind server-side flags.",
};

export default function Page() {
  if (hiddenOnLiveSite()) notFound();
  return <FeatureConsole />;
}
