import { describe, expect, it } from "vitest";
import { z } from "zod";
import { handle, HttpError, jsonError, toResponse } from "@/app/api/http";

const Action = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("hide"),
    pageId: z.string().min(1),
    reason: z.enum(["duplicate", "defer", "not-useful"]),
  }),
]);

describe("toResponse", () => {
  it("keeps an HttpError's status and message", async () => {
    const res = toResponse(new HttpError(409, "No current project"));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "No current project" });
  });

  it("maps a schema rejection to 400 with per-field issues, not 500", async () => {
    // The /api/outline/decision shape: a `reason` outside the enum is exactly
    // what a scripted caller sends, and used to come back as a 500 carrying a
    // raw multi-line ZodError dump in `error`.
    const err = Action.safeParse({ op: "hide", pageId: "p1", reason: "stale" }).error;
    expect(err).toBeDefined();

    const res = toResponse(err);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; issues: string[] };
    expect(body.error).toBe("Invalid request body");
    expect(body.issues).toHaveLength(1);
    expect(body.issues[0]).toMatch(/^reason: /);
  });

  it("still reports an unexpected throw as a 500", async () => {
    const res = toResponse(new Error("boom"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "boom" });
  });
});

describe("handle", () => {
  it("turns a throwing zod parse inside a route body into a 400", async () => {
    const res = await handle(async () => {
      Action.parse({ op: "hide", pageId: "", reason: "duplicate" });
      return jsonError("unreachable", 500);
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; issues: string[] };
    expect(body.issues[0]).toMatch(/^pageId: /);
  });
});
