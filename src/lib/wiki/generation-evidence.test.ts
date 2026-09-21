import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGenerationEvidence, generationEvidenceIsCurrent, MAX_GENERATION_EVIDENCE_CHARS } from "./generation-evidence";
let cwd: string;
beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), "generation-evidence-")); });
afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });
it("deduplicates approved locations and detects changed or deleted excerpts", async () => {
  await writeFile(join(cwd, "entry.ts"), "export const value = 1;\n");
  const evidence = await buildGenerationEvidence({ cwd, references: [{ kind: "file", path: "entry.ts" }], targetFiles: ["entry.ts"] });
  expect(evidence.requested).toBe(1);
  expect(evidence.prompt).toContain("export const value = 1");
  expect(await generationEvidenceIsCurrent(cwd, evidence)).toBe(true);
  await writeFile(join(cwd, "entry.ts"), "export const value = 2;\n");
  expect(await generationEvidenceIsCurrent(cwd, evidence)).toBe(false);
  await rm(join(cwd, "entry.ts"));
  expect(await generationEvidenceIsCurrent(cwd, evidence)).toBe(false);
});
it("omits missing, unresolved, unsafe, and forbidden inputs without blocking generation", async () => {
  await writeFile(join(cwd, "entry.ts"), "export const value = 1;\n");
  await writeFile(join(cwd, ".env"), "SECRET=never-in-prompt");
  const evidence = await buildGenerationEvidence({ cwd, references: [{ kind: "symbol", path: "entry.ts", symbol: "missingSymbol" }], targetFiles: ["missing.ts", "../outside.ts", ".env"] });
  expect(evidence.included).toBe(0);
  expect(evidence.omitted).toBe(4);
  expect(evidence.prompt).not.toContain("never-in-prompt");
  expect(evidence.prompt).toContain("omitted");
});
it("bounds supplied context and preserves cancellation", async () => {
  const files = Array.from({ length: 20 }, (_, i) => `file${i}.ts`);
  await Promise.all(files.map(file => writeFile(join(cwd, file), "x".repeat(10000))));
  const evidence = await buildGenerationEvidence({ cwd, targetFiles: files });
  expect(evidence.prompt.length).toBeLessThanOrEqual(MAX_GENERATION_EVIDENCE_CHARS);
  expect(evidence.included).toBeGreaterThan(0);
  expect(evidence.omitted).toBeGreaterThan(0);
  const controller = new AbortController(); controller.abort();
  await expect(buildGenerationEvidence({ cwd, targetFiles: files, signal: controller.signal })).rejects.toThrow();
});
