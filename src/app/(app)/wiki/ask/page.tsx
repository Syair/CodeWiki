import type { Metadata } from "next";
import { AskPage } from "@/components/wiki/ask-page";
import { servedScope, type ReaderParams } from "../scope";

export const metadata: Metadata = { title: "Ask" };

/**
 * `/wiki/ask` — the full-page mode of the **Ask** overlay. Not a
 * wiki Page: no id, no references, nothing stored — the same ephemeral
 * conversation the overlay holds, at reading width. The slug is reserved in
 * `static-routes.ts` so no generated page can shadow this route.
 */
export default async function Page({ params }: { params: ReaderParams }) {
  if (!(await servedScope(params, { wikiUrl: "/wiki/ask" }))) return null;
  return <AskPage />;
}
