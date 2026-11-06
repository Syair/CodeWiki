import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageRepairs } from "@/lib/drift/repair";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

import { readActionResponse } from "@/lib/http/action-result";
import { readRepairApply } from "@/lib/wiki/refresh/repair-client";
import { RepairPanel } from "./repair-panel";

const proposals: PageRepairs = {
  slug: "auth",
  repairs: [
    {
      refIndex: 0,
      ref: { kind: "symbol", path: "src/auth.ts", symbol: "login" },
      reason: "symbol login no longer resolves",
      candidates: [
        {
          ref: { kind: "symbol", path: "src/session.ts", symbol: "login" },
          confidence: "exact",
          reason: "same body, new file",
        },
      ],
    },
  ],
};

/** One answer from `/api/repair/apply`, as the route sends it. */
type Answer = { status: number; body: unknown };

let answers: Answer[] = [];
let applied: Array<Record<string, unknown>> = [];

beforeEach(() => {
  answers = [];
  applied = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/repair/propose")) {
        return new Response(JSON.stringify(proposals), { status: 200 });
      }
      applied.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const answer = answers.shift();
      if (!answer) throw new Error("no answer queued for /api/repair/apply");
      return new Response(JSON.stringify(answer.body), { status: answer.status });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  router.refresh.mockReset();
});

async function acceptFirst() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Accept repair" }));
  return user;
}

const values = ["F00DFEED0000", "c0ffee1"];
const confirmLabel = "I ran the fetch above: confirm these were never on main";

/** A 409 the route answers an `evidence-missing` refusal with. */
function missing(readAt: number, message: string): Answer {
  return {
    status: 409,
    body: {
      error: message,
      kind: "needs-checkout-remedy",
      code: "evidence-missing",
      remedy: "fetch-then-confirm",
      values,
      readAt,
      message,
    },
  };
}

/**
 * In a Wiki repository an accepted repair stamps a Location commit
 * (ADR-0059:94), so it can be refused for the checkout's sake. The panel
 * words every refusal in the route's one message, and answers an
 * `evidence-missing` one with a human's Missing-evidence confirmation.
 */
describe("RepairPanel", () => {
  it("notes the Location commit a wiki-repository repair stamped", async () => {
    answers.push({ status: 200, body: { ok: true, locatedAt: "0123456789ab" } });
    render(<RepairPanel slug="auth" trunk="main" />);

    await acceptFirst();

    expect(
      await screen.findByText(/^Anchor updated and stamped with Location commit/),
    ).toHaveTextContent(
      "Anchor updated and stamped with Location commit 0123456789ab, where this wiki " +
        "repository records the code was found — re-checking drift…",
    );
    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(applied[0]).not.toHaveProperty("confirmation");
  });

  it("names no Location commit for an in-repo repair, which stamps none", async () => {
    answers.push({ status: 200, body: { ok: true } });
    render(<RepairPanel slug="auth" trunk="main" />);

    await acceptFirst();

    expect(await screen.findByText("Anchor updated — re-checking drift…")).toBeVisible();
    expect(screen.queryByText(/Location commit/)).toBeNull();
  });

  it("confirms missing evidence with the refusal's values and readAt exactly, and answers a second refusal with its new readAt", async () => {
    const first =
      "This Page holds evidence the code repository's clone does not have (F00DFEED0000, " +
      "c0ffee1). Run `git fetch origin` in the code repository's main checkout (/repo). " +
      "Nothing was written.";
    const second =
      "No fetch of origin/main is recorded in /repo/.git/FETCH_HEAD since the refusal this " +
      "Missing-evidence confirmation answers was read. Then confirm again. Nothing was written.";
    answers.push(
      missing(1_790_000_000_000, first),
      missing(1_790_000_004_000, second),
      { status: 200, body: { ok: true, locatedAt: "0123456789ab" } },
    );
    render(<RepairPanel slug="auth" trunk="main" />);

    const user = await acceptFirst();
    const step = await screen.findByRole("region", { name: "Missing-evidence confirmation" });
    expect(within(step).getByText(first)).toBeVisible();
    for (const value of values) expect(within(step).getByText(value)).toBeVisible();

    await user.click(screen.getByRole("button", { name: confirmLabel }));
    expect(await screen.findByText(second)).toBeVisible();
    expect(screen.queryByText(first)).toBeNull();
    // The same proposal, with the refusal's values and read time, unchanged.
    expect(applied[1]).toStrictEqual({
      slug: "auth",
      refIndex: 0,
      original: proposals.repairs[0].ref,
      replacement: proposals.repairs[0].candidates[0].ref,
      confirmation: { shas: values, readAt: 1_790_000_000_000 },
    });

    await user.click(screen.getByRole("button", { name: confirmLabel }));
    expect(await screen.findByText(/Location commit/)).toBeVisible();
    expect(applied[2].confirmation).toStrictEqual({ shas: values, readAt: 1_790_000_004_000 });
  });

  const refusals: Array<[string, Answer]> = [
    [
      "a checkout-behind refusal",
      {
        status: 409,
        body: {
          error: "Behind: pull main in the code repository. Nothing was written.",
          kind: "needs-checkout-remedy",
          code: "checkout-behind",
          remedy: "pull",
          values: ["c0ffee1"],
          readAt: null,
          message: "Behind: pull main in the code repository. Nothing was written.",
        },
      },
    ],
    [
      "a shallow-history refusal",
      {
        status: 409,
        body: {
          error: "Shallow: fetch full history (git fetch --unshallow). Nothing was written.",
          kind: "needs-checkout-remedy",
          code: "shallow-history",
          remedy: "fetch-full-history",
          values: ["c0ffee1"],
          readAt: null,
          message: "Shallow: fetch full history (git fetch --unshallow). Nothing was written.",
        },
      },
    ],
    ...(["off-trunk", "configuration", "anchor-unavailable"] as const).map(
      (code): [string, Answer] => [
        `a ${code} refusal of the Location commit`,
        {
          status: 409,
          body: { error: `Refused ${code}.`, kind: "refused", code, message: `Refused ${code}.` },
        },
      ],
    ),
    [
      "a forbidden authority",
      {
        status: 403,
        body: {
          error: "An Unattended run never repairs an anchor.",
          kind: "forbidden",
          message: "An Unattended run never repairs an anchor.",
        },
      },
    ],
  ];

  it.each(refusals)("shows %s in its own words, with no confirmation and nothing read as missing", async (_, answer) => {
    answers.push(answer);
    render(<RepairPanel slug="auth" trunk="main" />);

    await acceptFirst();

    const message = (answer.body as { message: string }).message;
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.queryByRole("button", { name: confirmLabel })).toBeNull();
    expect(screen.queryByText(/not found/i)).toBeNull();
    expect(router.refresh).not.toHaveBeenCalled();
    // The proposal stays on offer: nothing was written.
    expect(screen.getByRole("button", { name: "Accept repair" })).toBeEnabled();
  });
});

describe("readRepairApply", () => {
  it("reads an evidence-missing refusal without a read time as a refusal, never as a step", async () => {
    // A confirmation answers readAt, so without one there is nothing to send.
    const message = "Missing, but no read time. Nothing was written.";
    const outcome = readRepairApply(
      await readActionResponse(
        new Response(
          JSON.stringify({
          error: message,
          kind: "needs-checkout-remedy",
          code: "evidence-missing",
          remedy: "fetch-then-confirm",
          values,
          message,
          }),
          { status: 409 },
        ),
      ),
    );
    expect(outcome).toEqual({ kind: "refused", message });
  });

  it("reads a failure with no structured body by its error, never as a success", async () => {
    const outcome = readRepairApply(
      await readActionResponse(
        new Response(JSON.stringify({ error: "Page changed since the proposal." }), { status: 409 }),
      ),
    );
    expect(outcome).toEqual({ kind: "refused", message: "Page changed since the proposal." });
  });
});
