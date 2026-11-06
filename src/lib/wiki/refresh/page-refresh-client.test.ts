import { afterEach, describe, expect, it, vi } from "vitest";
import { runPageRevalidation } from "./page-refresh-client";

function answer(status: number, body: unknown): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("page refresh client", () => {
  it("reads a refusal's status body back as the result it is", async () => {
    answer(409, { status: "busy", error: "Another wiki write is in progress. Try again shortly." });
    await expect(runPageRevalidation("alpha")).resolves.toMatchObject({ status: "busy" });
  });

  it("reads a failure that carries no result as a transport error", async () => {
    answer(500, { error: "Internal server error (ref 0badf00d)", ref: "0badf00d" });
    await expect(runPageRevalidation("alpha")).resolves.toEqual({
      status: "transport-error",
      message: "Internal server error (ref 0badf00d)",
    });
  });
});
