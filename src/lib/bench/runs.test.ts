import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { scratchDir } from "@/test/scratch-dir";

import { loadTraces } from "./runs";
import { TRACES_DIR } from "./serialize";
import { TRACE_SCHEMA_VERSION } from "./trace";

let root: string;
beforeEach(async () => {
  root = await scratchDir("codewiki-runs-");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(path: string, text: string): Promise<void> {
  await mkdir(join(root, path, ".."), { recursive: true });
  await writeFile(join(root, path), text, "utf8");
}

describe("loadTraces", () => {
  it("is null for a run that left no traces", async () => {
    expect(await loadTraces(root, "run-a")).toBeNull();
  });

  it("parses each trial file, reporting skipped lines by file", async () => {
    const start = JSON.stringify({ kind: "trial-start", schemaVersion: TRACE_SCHEMA_VERSION, caseId: "a", trialIndex: 0 });
    await put(join(TRACES_DIR, "run-a", "a-1.jsonl"), `${start}\nnot json\n`);
    const traces = await loadTraces(root, "run-a");
    expect(traces?.trials).toHaveLength(1);
    expect(traces?.trials[0]![0]!.kind).toBe("trial-start");
    expect(traces?.problems).toEqual(["a-1.jsonl: line 2 is not JSON"]);
  });
});
