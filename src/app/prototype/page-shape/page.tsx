import { VariantMDX } from "./variants/VariantMDX";

// PROTOTYPE — hand-written React mirroring what a Claude-generated MDX page
// would compile to. The on-disk format is .codewiki/<slug>.mdx; this route
// renders the React equivalent with fake content (Stripe checkout flow) so
// the visual target is concrete before the MDX compilation pipeline exists.
// See ADR-0004 and NOTES.md for the decision rationale.
export default function Page() {
  return <VariantMDX />;
}
