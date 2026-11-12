import type { Metadata } from "next";
import { ReviewWorkbench } from "@/components/review/review-workbench";

export const metadata: Metadata = { title: "Review" };

/**
 * `/review` — the read-only Review workbench (ADR-0072). Outside `/wiki`: it
 * is about a change, not a Page, and needs the full width for three columns.
 */
export default function Page() {
  return <ReviewWorkbench />;
}
