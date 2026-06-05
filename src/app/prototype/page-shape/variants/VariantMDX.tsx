"use client";

import {
  Citation,
  CodeEmbed,
  CrossLink,
  Mermaid,
  Note,
  Screenshot,
  Step,
  StepList,
  Tab,
  Tabs,
} from "@/components/mdx";

export function VariantMDX() {
  return (
    <article className="mx-auto max-w-3xl px-6 pb-32 pt-10">
      {/* Header */}
      <div className="mb-2 flex items-center gap-2">
        <span className="rounded bg-indigo-100 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider text-indigo-900 dark:bg-indigo-950 dark:text-indigo-100">
          Flow
        </span>
        <span className="font-mono text-xs text-muted-foreground">
          src/billing/checkout.ts · src/lib/stripe.ts
        </span>
      </div>
      <h1 className="text-3xl font-semibold tracking-tight">
        Stripe checkout flow
      </h1>
      <p className="mt-3 text-sm text-muted-foreground">
        Generated at <span className="font-mono">a1b2c3d</span> · all references
        fresh
      </p>

      <p className="mt-6 text-base leading-relaxed text-foreground/90">
        From the moment a user clicks <em>Upgrade</em> on the pricing page, we
        redirect them through Stripe Checkout and back. The local subscription
        record is created not on the redirect-back, but by the{" "}
        <CrossLink page="Webhook → DB sync" /> flow that processes Stripe&apos;s
        signed webhook events.
      </p>

      {/* SEQUENCE */}
      <h2 className="mt-10 text-xl font-semibold tracking-tight">
        Sequence
      </h2>
      <Mermaid
        chart={`sequenceDiagram
  participant U as Browser
  participant A as BillingApp API
  participant S as Stripe
  participant W as Webhook handler
  participant D as DB

  U->>A: POST /api/billing/checkout
  A->>A: requireAuth + validate planId
  A->>S: stripe.checkout.sessions.create
  S-->>A: session.url + session.id
  A-->>U: 303 redirect to session.url
  U->>S: completes payment on Stripe
  S->>U: 303 redirect to /billing/success
  S->>W: POST /api/webhooks/stripe (async)
  W->>W: verifyWebhookSignature
  W->>D: upsert Subscription
  D-->>W: ok
  W-->>S: 200`}
      />

      <Note type="info" title="Why two redirects, not one">
        <p>
          The user sees <code>/billing/success</code> the instant Stripe
          redirects them — but the local <code>Subscription</code> row may not
          exist yet, because the webhook can arrive seconds later. The success
          page polls for up to 10s before showing the dashboard.
        </p>
      </Note>

      {/* STATE */}
      <h2 className="mt-10 text-xl font-semibold tracking-tight">
        Subscription state machine
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">
        The state column on the <code>Subscription</code> row, driven entirely
        by Stripe webhooks after the initial checkout.
      </p>
      <Mermaid
        chart={`stateDiagram-v2
  [*] --> incomplete: checkout.session.created
  incomplete --> trialing: invoice.payment_succeeded (trial)
  incomplete --> active: invoice.payment_succeeded
  trialing --> active: trial_will_end + paid
  active --> past_due: invoice.payment_failed
  past_due --> active: invoice.payment_succeeded
  past_due --> canceled: max retries exhausted
  active --> canceled: customer.subscription.deleted
  canceled --> [*]`}
      />

      {/* USER-FACING STEPS */}
      <h2 className="mt-10 text-xl font-semibold tracking-tight">
        How the user experiences it
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Three screens, two of them on Stripe&apos;s domain. Screenshots are
        annotated so the relevant UI element is unambiguous.
      </p>

      <StepList>
        <Step number={1} title="User picks a plan">
          <p>
            The pricing page renders three plans. Clicking{" "}
            <strong>Upgrade</strong> on the Pro card posts to{" "}
            <Citation
              path="src/app/api/billing/checkout/route.ts"
              symbol="POST"
            />
            , which calls{" "}
            <Citation
              path="src/billing/checkout.ts"
              symbol="startCheckout"
            />
            .
          </p>
          <Screenshot
            src="/screenshots/pricing.svg"
            alt="BillingApp pricing page"
            caption="The pricing page in production"
            annotations={[
              {
                x: 50.5,
                y: 79,
                w: 17.5,
                h: 9,
                marker: "1",
                label:
                  "Clicking 'Upgrade' fires POST /api/billing/checkout with the plan id.",
              },
              {
                x: 55,
                y: 35,
                marker: "2",
                label:
                  "The 'POPULAR' badge is configured per-plan in src/billing/plans.ts.",
              },
            ]}
          />
        </Step>

        <Step number={2} title="Stripe Checkout collects payment">
          <p>
            The API returns a session URL and the browser is 303-redirected to{" "}
            <code>checkout.stripe.com</code>. From here, the user is on
            Stripe&apos;s domain — we have no visibility into what they do.
          </p>
          <Screenshot
            src="/screenshots/stripe-checkout.svg"
            alt="Stripe Checkout page"
            caption="Stripe-hosted checkout — outside our app entirely"
            annotations={[
              {
                x: 6.5,
                y: 31,
                w: 37.5,
                h: 35,
                marker: "1",
                label:
                  "Line items are pre-populated from the Stripe Price we created with the session.",
              },
              {
                x: 50,
                y: 76,
                w: 40.5,
                h: 11,
                marker: "2",
                label:
                  "On submit, Stripe handles 3D Secure and any retries. We never see the card.",
              },
            ]}
          />
        </Step>

        <Step number={3} title="Success page polls for the subscription row">
          <p>
            Stripe redirects to <code>/billing/success?session_id=…</code>. The
            page calls <Citation
              path="src/billing/subscriptions.ts"
              symbol="findBySessionId"
            />{" "}
            and polls for up to 10s. The row appears once the webhook lands.
          </p>
          <Screenshot
            src="/screenshots/success.svg"
            alt="BillingApp success page"
            caption="The success page — but the DB row may still be pending"
            annotations={[
              {
                x: 47,
                y: 31,
                marker: "!",
                label:
                  "The check icon shows as soon as we get here — even before the webhook has created the row.",
              },
            ]}
          />
        </Step>
      </StepList>

      {/* KEY CODE */}
      <h2 className="mt-10 text-xl font-semibold tracking-tight">Key code</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        The entry point is <Citation
          path="src/billing/checkout.ts"
          symbol="startCheckout"
        />. Everything else is glue.
      </p>

      <CodeEmbed
        path="src/billing/checkout.ts"
        symbol="startCheckout"
        code={`export async function startCheckout(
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
}`}
        highlight={[7, 8, 9, 10, 11, 12]}
      />

      <Tabs>
        <Tab id="before" label="Before refactor">
          <CodeEmbed
            path="src/billing/checkout.ts"
            symbol="startCheckout"
            code={`// Old version — created the Subscription row immediately
const session = await stripe.checkout.sessions.create({ ... });
await db.subscription.create({
  userId,
  status: "incomplete",
  stripeSessionId: session.id,
});
return { url: session.url! };`}
          />
        </Tab>
        <Tab id="after" label="After refactor">
          <CodeEmbed
            path="src/billing/checkout.ts"
            symbol="startCheckout"
            code={`// Current — defer DB write entirely to the webhook handler
const session = await stripe.checkout.sessions.create({ ... });
return { url: session.url! };`}
          />
        </Tab>
      </Tabs>

      <Note type="warning" title="Webhook is the source of truth">
        <p>
          We deliberately do not write to the database before the webhook.
          Earlier versions did, and it led to orphan <code>incomplete</code>{" "}
          rows when users abandoned checkout. See{" "}
          <CrossLink page="Webhook → DB sync" /> for the actual write path.
        </p>
      </Note>

      {/* DECISION TREE */}
      <h2 className="mt-10 text-xl font-semibold tracking-tight">
        What if the webhook never arrives?
      </h2>
      <Mermaid
        chart={`flowchart TD
  A[User lands on /billing/success] --> B{Subscription row exists?}
  B -->|yes| C[Show 'You're on Pro now']
  B -->|no| D[Poll every 1s, up to 10s]
  D --> E{Found within 10s?}
  E -->|yes| C
  E -->|no| F[Show 'Payment received - processing'<br/>+ background job to reconcile]
  F --> G[Email user once subscription row is created]`}
      />

      <Note type="tip" title="Reconciliation worker">
        <p>
          The background job that catches lost webhooks lives in{" "}
          <Citation
            path="src/jobs/handlers/stripeReconcile.ts"
            symbol="run"
          />. It runs every 5 minutes and lists Stripe sessions with no local
          row.
        </p>
      </Note>

      {/* RELATED */}
      <h2 className="mt-10 text-xl font-semibold tracking-tight">Related</h2>
      <div className="mt-3 flex flex-wrap gap-2">
        <CrossLink page="Webhook → DB sync" />
        <CrossLink page="Background job dispatch" />
        <CrossLink page="src/billing/" />
        <CrossLink page="Domain terms" />
      </div>

      {/* PALETTE FOOTER */}
      <div className="mt-16 rounded-lg border border-dashed border-border bg-muted/30 p-4 text-xs">
        <p className="font-semibold uppercase tracking-wider text-muted-foreground">
          Components used on this page (MDX)
        </p>
        <ul className="mt-2 grid grid-cols-2 gap-1 font-mono text-muted-foreground sm:grid-cols-3">
          <li>&lt;Citation&gt;</li>
          <li>&lt;CrossLink&gt;</li>
          <li>&lt;Mermaid&gt; (sequence)</li>
          <li>&lt;Mermaid&gt; (state)</li>
          <li>&lt;Mermaid&gt; (flowchart)</li>
          <li>&lt;StepList&gt;/&lt;Step&gt;</li>
          <li>&lt;Screenshot&gt; w/ annotations</li>
          <li>&lt;CodeEmbed&gt; w/ highlight</li>
          <li>&lt;Note&gt; (info/warning/tip)</li>
          <li>&lt;Tabs&gt;</li>
        </ul>
      </div>
    </article>
  );
}
