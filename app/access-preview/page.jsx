import { Suspense } from "react";
import { notFound } from "next/navigation";
import AccessPreview from "../../components/access/AccessPreview";
import { hiddenOnLiveSite } from "../../lib/mode.mjs";

export const dynamic = "force-dynamic";
export const metadata = { title: "Access preview · Contact Center" };

// Hidden preview of the access screens. It stays a 404 on a live site and
// unless ACCESS_PREVIEW=1 is set, so nothing here shows in the app while
// sign-in is still switched off.
export default function Page() {
  if (hiddenOnLiveSite() || process.env.ACCESS_PREVIEW !== "1") notFound();
  return (
    <Suspense fallback={null}>
      <AccessPreview />
    </Suspense>
  );
}
