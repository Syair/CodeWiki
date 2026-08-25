import type { Metadata } from "next";
import { AskPage } from "@/components/wiki/ask-page";

export const metadata: Metadata = { title: "Ask" };

/**
 * `/wiki/ask` — the full-page mode of the **Ask** overlay (ADR-0052). Not a
 * wiki Page: no id, no references, nothing stored — the same ephemeral
 * conversation the overlay holds, at reading width. The slug is reserved in
 * `static-routes.ts` so no generated page can shadow this route.
 */
export default function Page() {
  return <AskPage />;
}
