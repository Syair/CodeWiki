export type DriftState = "fresh" | "stale" | "broken";

export type PageNode = {
  id: string;
  title: string;
  type: "flow" | "overview" | "module" | "glossary";
  drift: DriftState;
  staleReason?: string;
};

export const PAGES: PageNode[] = [
  {
    id: "overview-billingapp",
    title: "What is BillingApp?",
    type: "overview",
    drift: "fresh",
  },
  {
    id: "flow-login",
    title: "Login flow",
    type: "flow",
    drift: "stale",
    staleReason: "2 of 5 cited symbols changed since generation",
  },
  {
    id: "flow-stripe-checkout",
    title: "Stripe checkout flow",
    type: "flow",
    drift: "fresh",
  },
  {
    id: "flow-webhook-sync",
    title: "Webhook → DB sync",
    type: "flow",
    drift: "fresh",
  },
  {
    id: "flow-password-reset",
    title: "Password reset flow",
    type: "flow",
    drift: "fresh",
  },
  {
    id: "flow-jobs-dispatch",
    title: "Background job dispatch",
    type: "flow",
    drift: "stale",
    staleReason: "1 cited symbol changed since generation",
  },
  {
    id: "flow-old-auth",
    title: "Old auth middleware",
    type: "flow",
    drift: "broken",
    staleReason: "5 of 5 cited symbols no longer exist",
  },
  {
    id: "module-auth",
    title: "src/auth/",
    type: "module",
    drift: "fresh",
  },
  {
    id: "module-billing",
    title: "src/billing/",
    type: "module",
    drift: "fresh",
  },
  {
    id: "module-jobs",
    title: "src/jobs/",
    type: "module",
    drift: "fresh",
  },
  {
    id: "glossary-domain",
    title: "Domain terms",
    type: "glossary",
    drift: "fresh",
  },
];

export type RecentChange = {
  pageId: string;
  when: string;
  kind: "regenerated" | "now-stale" | "now-broken" | "created";
};

export const RECENT_CHANGES: RecentChange[] = [
  {
    pageId: "flow-jobs-dispatch",
    when: "2h ago",
    kind: "now-stale",
  },
  {
    pageId: "module-jobs",
    when: "yesterday",
    kind: "regenerated",
  },
  {
    pageId: "flow-login",
    when: "2d ago",
    kind: "now-stale",
  },
  {
    pageId: "flow-old-auth",
    when: "3d ago",
    kind: "now-broken",
  },
  {
    pageId: "flow-webhook-sync",
    when: "5d ago",
    kind: "regenerated",
  },
];

// The page currently being read in the reader prototype.
export const CURRENT_PAGE_ID = "flow-stripe-checkout";

export const GENERATED_AT_SHA = "a1b2c3d";
export const HEAD_SHA = "f9e8d7c";
