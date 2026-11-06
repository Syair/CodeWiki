import { afterEach, describe, expect, it, vi } from "vitest";
import type { CheckoutRemedyRefusal } from "@/lib/wiki/placement/checkout-refusal";
import { needsFullRepair, runPageRefresh, runPageRevalidation } from "./page-refresh-client";

function answer(status: number, body: unknown): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const behind: CheckoutRemedyRefusal = {
  code: "checkout-behind",
  remedy: "pull",
  values: ["c0ffee1"],
  readAt: null,
  message: "This Page holds evidence newer than 0123456789ab. Pull main. Nothing was written.",
};

describe("page refresh client", () => {
  it("reads a refusal in the server's words, with no Checkout refusal when it carries none", async () => {
    answer(409, { status: "busy", error: "Another wiki write is in progress. Try again shortly." });
    await expect(runPageRevalidation("alpha")).resolves.toMatchObject({
      ok: false,
      status: 409,
      error: "Another wiki write is in progress. Try again shortly.",
      refusal: null,
    });
  });

  it("reads a Checkout refusal off the refused body", async () => {
    answer(409, { status: "needs-checkout-remedy", slug: "alpha", ...behind, error: behind.message, refusal: behind });
    await expect(runPageRevalidation("alpha")).resolves.toMatchObject({
      ok: false,
      error: behind.message,
      refusal: behind,
    });
  });

  it("tells a refresh only a complete rebuild can repair from any other refusal", async () => {
    answer(409, { status: "needs-full-repair", slug: "alpha", attempts: 1, errors: ["x"], error: "x" });
    const repair = await runPageRefresh({ slug: "alpha", agent: { agentId: "codex", model: "", effort: "" } });
    answer(409, { status: "invalid", errors: ["x"], error: "x" });
    const invalid = await runPageRefresh({ slug: "alpha", agent: { agentId: "codex", model: "", effort: "" } });

    expect(!repair.ok && needsFullRepair(repair)).toBe(true);
    expect(!invalid.ok && needsFullRepair(invalid)).toBe(false);
  });
});
