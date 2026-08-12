import { describe, expect, it, vi } from "vitest";
import {
  selectExplicitTarget,
  TargetSelectionError,
} from "../bin/select-target.mjs";

const input = {
  url: "http://localhost:3000",
  target: "/repo/new",
  localToken: "token",
};

async function runStartup(fetchImpl: typeof fetch) {
  const openBrowser = vi.fn();
  try {
    await selectExplicitTarget({ ...input, fetchImpl });
    openBrowser("http://localhost:3000");
    return { error: null, openBrowser };
  } catch (error) {
    return { error, openBrowser };
  }
}

describe("CLI target selection", () => {
  it("aborts on a 400 registration response and never opens a stale URL", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: "path is not registered" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    );

    const result = await runStartup(fetchImpl);

    expect(result.error).toBeInstanceOf(TargetSelectionError);
    expect((result.error as Error).message).toBe(
      "project registration failed with HTTP 400: path is not registered",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.openBrowser).not.toHaveBeenCalled();
  });

  it("aborts on a 409 current-project response and never opens a stale URL", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(
        new Response("another selection is in progress", { status: 409 }),
      );

    const result = await runStartup(fetchImpl);

    expect(result.error).toBeInstanceOf(TargetSelectionError);
    expect((result.error as Error).message).toBe(
      "current-project selection failed with HTTP 409: another selection is in progress",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1]?.[0]).toBe(
      "http://localhost:3000/api/projects/current",
    );
    expect(result.openBrowser).not.toHaveBeenCalled();
  });
});
