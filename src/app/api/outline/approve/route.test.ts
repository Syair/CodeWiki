import { join } from "node:path";
import { rm } from "node:fs/promises";
import { it, expect, vi } from "vitest";
import { patchState, getState, clearOutlineStates } from "@/lib/wiki/planning/outline-state";
import { scratchDir } from "@/test/scratch-dir";
import { GET as state } from "../state/route";
import { POST as edit } from "../edit/route";
import { POST as approve } from "./route";

it("requires the revision from the reader and rejects an older approval or edit with 409", async () => {
  const cwd = await scratchDir("review-route-");
  vi.stubEnv("CODEWIKI_TEST_STATE_DIR", join(cwd, "state"));
  vi.stubEnv("CODEWIKI_TARGET", cwd);
  const request = (body: unknown) => new Request("http://localhost/api/outline", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    patchState(cwd, { phase: "review", draftPages: [
      { id: "one", title: "Old proposal", type: "flow", origin: "agent", purpose: "Why", topic: "What", candidate_references: [] },
    ] });
    const { reviewRevision } = await (await state(new Request("http://localhost/api/outline/state"))).json();
    expect(reviewRevision).toMatch(/^[a-f0-9]{64}$/);
    const rename = { op: "rename", id: "one", title: "New proposal", reviewRevision };
    const saved = await edit(request(rename));
    expect(saved.status).toBe(200);
    expect((await saved.json()).reviewRevision).not.toBe(reviewRevision);
    expect((await edit(request({ ...rename, title: "Overwritten" }))).status).toBe(409);
    const input = { pageIds: ["one"], agentId: "unused" };
    expect((await approve(request(input))).status).toBe(400);
    expect((await approve(request({ ...input, reviewRevision }))).status).toBe(409);
    expect(getState(cwd)).toMatchObject({ phase: "review", batch: [], draftPages: [{ title: "New proposal" }] });
  } finally {
    vi.unstubAllEnvs();
    clearOutlineStates(cwd);
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
});
