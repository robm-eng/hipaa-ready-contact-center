import { Suspense } from "react";
import { notFound } from "next/navigation";
import LinesPreview from "../../components/lines/LinesPreview";
import { hiddenOnLiveSite } from "../../lib/mode.mjs";

export const dynamic = "force-dynamic";
export const metadata = { title: "Lines preview · Contact Center" };

// Hidden preview of the lines screens. It stays a 404 on a live site and
// unless LINES_PREVIEW=1 is set, so nothing here shows in the app until live
// state is connected.
export default function Page() {
  if (hiddenOnLiveSite() || process.env.LINES_PREVIEW !== "1") notFound();
  return (
    <Suspense fallback={null}>
      <LinesPreview />
    </Suspense>
  );
}
