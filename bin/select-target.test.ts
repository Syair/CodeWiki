import { describe, expect, it, vi } from "vitest";
import { selectExplicitTarget } from "./select-target.mjs";

const input = {
  url: "http://localhost:3000",
  target: "/repo/new",
  localToken: "token",
};

describe("CLI target selection", () => {
  it("rejects on a 400 registration response without attempting the selection", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: "path is not registered" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    );

    await expect(selectExplicitTarget({ ...input, fetchImpl })).rejects.toThrow(
      "project registration failed with HTTP 400: path is not registered",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects on a 409 current-project response, naming the selection request", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(
        new Response("another selection is in progress", { status: 409 }),
      );

    await expect(selectExplicitTarget({ ...input, fetchImpl })).rejects.toThrow(
      "current-project selection failed with HTTP 409: another selection is in progress",
    );
    expect(fetchImpl.mock.calls.map(([endpoint]) => endpoint)).toEqual([
      "http://localhost:3000/api/projects",
      "http://localhost:3000/api/projects/current",
    ]);
  });

  it("registers then selects the target with the local token, and resolves", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));

    await expect(selectExplicitTarget({ ...input, fetchImpl })).resolves.toBeUndefined();
    for (const [url, init] of fetchImpl.mock.calls) {
      const own = String(url).endsWith("/current") ? { requireOwnCheckout: true } : {};
      expect(init).toMatchObject({ method: "POST", body: JSON.stringify({ path: "/repo/new", ...own }) });
      expect((init?.headers as Record<string, string>)["x-codewiki-local-token"]).toBe("token");
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
