/**
 * Mock source bodies for the citations referenced on the current page
 * (Stripe checkout flow). The reader prototype displays these when the user
 * clicks a Citation pill; in production this would be live-resolved via
 * tree-sitter against the current source.
 */

export type MockSource = {
  path: string;
  symbol?: string;
  language: string;
  body: string;
  startLine: number;
};

const SOURCES: MockSource[] = [
  {
    path: "src/billing/checkout.ts",
    symbol: "startCheckout",
    language: "typescript",
    startLine: 12,
    body: `export async function startCheckout(
  userId: string,
  planId: string,
): Promise<{ url: string }> {
  const plan = await getPlanById(planId);
  if (!plan) throw new Error("Unknown plan");

  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer: await ensureStripeCustomer(userId),
    line_items: [{ price: plan.stripePriceId, quantity: 1 }],
    success_url: \`\${APP_URL}/billing/success?session_id={CHECKOUT_SESSION_ID}\`,
    cancel_url: \`\${APP_URL}/pricing\`,
  });

  return { url: session.url! };
}`,
  },
  {
    path: "src/app/api/billing/checkout/route.ts",
    symbol: "POST",
    language: "typescript",
    startLine: 8,
    body: `export async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  const body = await req.json();
  const planId = checkoutSchema.parse(body).planId;

  const { url } = await startCheckout(user.id, planId);
  return NextResponse.redirect(url, { status: 303 });
}`,
  },
  {
    path: "src/billing/subscriptions.ts",
    symbol: "findBySessionId",
    language: "typescript",
    startLine: 34,
    body: `export async function findBySessionId(sessionId: string) {
  return db.subscription.findFirst({
    where: { stripeSessionId: sessionId },
    include: { plan: true },
  });
}`,
  },
  {
    path: "src/jobs/handlers/stripeReconcile.ts",
    symbol: "run",
    language: "typescript",
    startLine: 22,
    body: `export async function run() {
  // Look back 30 minutes for sessions Stripe knows about but we don't
  const recent = await stripe.checkout.sessions.list({
    limit: 100,
    created: { gte: Math.floor(Date.now() / 1000) - 1800 },
  });
  for (const session of recent.data) {
    if (session.status !== "complete") continue;
    const local = await findBySessionId(session.id);
    if (!local) await reconcileSession(session);
  }
}`,
  },
];

export function findSource(path: string, symbol?: string): MockSource | null {
  return (
    SOURCES.find((s) => s.path === path && s.symbol === symbol) ??
    SOURCES.find((s) => s.path === path) ??
    null
  );
}
