import { VariantC } from "./variants/VariantC";

// PROTOTYPE — docs-site shape locked. Variants A (Notion three-pane) and B
// (reader-first minimal) were considered and rejected. See NOTES.md and
// ADR-0005 for the decision rationale. This route will be promoted to the
// real product surface once the MDX pipeline and Survey/Generate passes exist.
export default function Page() {
  return <VariantC />;
}
