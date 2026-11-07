import { afterEach, beforeEach, expect, it } from "vitest";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRefreshTiming, type RefreshRunReport } from "./refresh-timing";
import { scratchDir } from "@/test/scratch-dir";
import { createFakeAgent } from "@/test/agents";

let wikiDir: string;
beforeEach(async () => {
  wikiDir = await scratchDir("refresh-timing-");
});
afterEach(async () => {
  await rm(wikiDir, { recursive: true, force: true });
});

const agent = { id: "fake", model: null, effort: null };

it("charges group phases to the run, except preparation the run already timed", async () => {
  const timing = createRefreshTiming({ wikiDir, agent, kind: "batch", pages: 4, groupConcurrency: 2 });
  await timing.measure("prepare", async () => {});
  const later = timing.group(1, ["page-4"]);
  const first = timing.group(0, ["page-1", "page-2", "page-3"]);
  first.add("prepare", 40);
  first.add("validate", 5);
  later.add("publish", 7);
  const timed = first.timeAgent(createFakeAgent({ respond: "{}" }));
  await timed.invoke("prompt", { cwd: process.cwd() });
  first.transientRetry();
  later.publishQueue(12);
  later.finish(["updated"]);
  first.finish(["updated", "updated", "conflict"]);
  first.finish(["ignored"]);
  await timing.finish("completed", ["updated", "updated", "conflict", "updated"]);

  const [name] = await readdir(join(wikiDir, ".cache", "refresh-runs"));
  const report = JSON.parse(
    await readFile(join(wikiDir, ".cache", "refresh-runs", name), "utf8"),
  ) as RefreshRunReport;
  expect(report.id).toBe(timing.id);
  expect(report.groups.map(({ index }) => index)).toEqual([0, 1]);
  expect(report.groups[0]).toMatchObject({
    agentCalls: 1,
    transientRetries: 1,
    outcomes: { updated: 2, conflict: 1 },
  });
  expect(report.groups[0].phases).toMatchObject({ prepare: 40, validate: 5 });
  // Waiting behind an earlier group's commit is not the group's own publish.
  expect(report.groups[1]).toMatchObject({ publishQueueMs: 12 });
  expect(report.groups[1].phases.publish).toBe(7);
  // Member preparation is inside the run's own wall-time `prepare` stage.
  expect(report.phases.prepare).toBeLessThan(40);
  expect(report.phases).toMatchObject({ validate: 5, publish: 7 });
  expect(report).toMatchObject({
    status: "completed",
    agentCalls: 1,
    transientRetries: 1,
    publishQueueMs: 12,
    outcomes: { updated: 3, conflict: 1 },
  });
  expect(report).not.toHaveProperty("prompt");
});

it("tolerates unwritable storage", async () => {
  const file = join(wikiDir, "not-a-directory");
  await writeFile(file, "block");
  const timing = createRefreshTiming({ wikiDir: file, agent, kind: "page", pages: 1, groupConcurrency: 1 });
  await expect(timing.finish("failed", [])).resolves.toBeUndefined();
});
