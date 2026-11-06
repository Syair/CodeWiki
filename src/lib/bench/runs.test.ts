import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { scratchDir } from "@/test/scratch-dir";

import { EXPERIMENTS_DIR, loadTraces, loadTrials } from "./runs";
import { BLESSED_RESULTS_DIR, LOCAL_RESULTS_DIR, TRACES_DIR } from "./serialize";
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

describe("loadTrials", () => {
  it("reads a run wherever it was written or archived, CRLF included", async () => {
    await put(join(BLESSED_RESULTS_DIR, "run-a", "trials.jsonl"), '{"caseId":"a"}\n');
    await put(join(LOCAL_RESULTS_DIR, "run-b", "trials.jsonl"), '{"caseId":"b"}\r\n{"caseId":"c"}\r\n');
    await put(join(EXPERIMENTS_DIR, "cod-204", "run-c", "trials.jsonl"), '{"caseId":"d"}\n');
    expect((await loadTrials(root, "run-a")).map((t) => t.caseId)).toEqual(["a"]);
    expect((await loadTrials(root, "run-b")).map((t) => t.caseId)).toEqual(["b", "c"]);
    expect((await loadTrials(root, "run-c")).map((t) => t.caseId)).toEqual(["d"]);
  });

  it("names the run it could not find", async () => {
    await expect(loadTrials(root, "run-missing")).rejects.toThrow(/run-missing/);
  });
});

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
