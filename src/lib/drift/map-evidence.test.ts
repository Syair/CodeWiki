import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sourceFingerprint } from "@/lib/code/hash";
import * as sourceReader from "@/lib/code/read-source";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import { featureMapFixture } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { captureReferenceHashesStrict } from "./capture";
import {
  captureFeatureEvidence,
  captureMapEvidence,
  readSourceSnapshot,
  type SourceSnapshotReading,
} from "./map-evidence";

const PLAN = `export function runBatch(pages: string[]): number {
  return pages.length;
}

export const api = {
  handle(req: string) { return req; },
};

export const legacy = {
  handle(req: string) { return req.trim(); },
};
`;

const NOW = new Date("2026-11-18T09:30:00.000Z");

const REFERENCES: ReferenceAnchor[] = [
  { kind: "symbol", path: "src/plan.ts", symbol: "runBatch" },
  { kind: "lines", path: "src/plan.ts", lines: [1, 3] },
  { kind: "file", path: "src/plan.ts" },
];

/** The hashes Publication's strict capture stamps on a Page citing `references`. */
async function pageHashes(cwd: string, references: ReferenceAnchor[]): Promise<(string | undefined)[]> {
  const yaml = references
    .map((ref) =>
      ref.kind === "symbol"
        ? `  - kind: symbol\n    path: ${ref.path}\n    symbol: ${ref.symbol}`
        : ref.kind === "lines"
          ? `  - kind: lines\n    path: ${ref.path}\n    lines: [${ref.lines.join(", ")}]`
          : `  - kind: file\n    path: ${ref.path}`,
    )
    .join("\n");
  const page = `---\ntitle: Planning\ntype: flow\ngenerated_at_sha: abc123\nreferences:\n${yaml}\n---\n\nBody.\n`;
  const captured = await captureReferenceHashesStrict(page, cwd);
  if (!captured.ok) throw new Error(captured.errors.join("\n"));
  return splitPage(captured.source)!.frontmatter.references.map((ref) => ref.body_hash);
}

describe("Map evidence capture", () => {
  let cwd: string;
  let reading: SourceSnapshotReading;
  let stamp: string;

  beforeAll(async () => {
    cwd = await scratchDir("codewiki-map-evidence-");
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src", "plan.ts"), PLAN, "utf8");
    await writeFile(join(cwd, "src", "outline.ts"), "export const outline = 1;\n", "utf8");
    await writeFile(join(cwd, "src", "draft.ts"), "export const draft = 1;\n", "utf8");
    await writeFile(join(cwd, "src", "scratch.ts"), "export const scratch = 1;\n", "utf8");
    const git = stampingGit({
      cwd,
      files: ["src/plan.ts", "src/outline.ts", "src/draft.ts"],
      dirtyFiles: ["src/draft.ts"],
    });
    stamp = git.stamp;
    const snapshot = await readSourceSnapshot(cwd, git.git);
    if (!snapshot.ok) throw new Error(snapshot.message);
    reading = snapshot.reading;
  });

  afterAll(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("hashes a Reference to the hash a Page's Reference gets at the same snapshot", async () => {
    const onPage = await pageHashes(cwd, REFERENCES);
    for (const [index, reference] of REFERENCES.entries()) {
      const captured = await captureMapEvidence(cwd, reference, reading, NOW);
      expect(captured).toEqual({
        ok: true,
        capture: {
          state: "captured",
          contentHash: onPage[index],
          snapshot: { commit: stamp, clean: true },
          capturedAt: NOW.toISOString(),
        },
      });
    }
  });

  it("stamps the commit as a Page stamps one: 12 hex digits of HEAD", () => {
    expect(reading.commit).toMatch(/^[0-9a-f]{12}$/);
    expect(reading.head.startsWith(reading.commit)).toBe(true);
  });

  it("says so when the cited file holds uncommitted changes", async () => {
    const captured = await captureMapEvidence(cwd, { kind: "file", path: "src/draft.ts" }, reading, NOW);
    expect(captured.ok && captured.capture.snapshot).toEqual({ commit: stamp, clean: false });
  });

  it("checks unchanged bytes and resolves the Reference from one read", async () => {
    const reader = vi.spyOn(sourceReader, "readProjectFile");
    try {
      const captured = await captureMapEvidence(cwd, REFERENCES[0], reading, NOW, { expectedFingerprint: sourceFingerprint(PLAN) });
      expect(captured).toMatchObject({ ok: true, capture: { state: "captured" } });
      expect(reader).toHaveBeenCalledTimes(1);
    } finally {
      reader.mockRestore();
    }
  });

  it("refuses whitespace-only changes even when normalized hashes match", async () => {
    const reference: ReferenceAnchor = { kind: "file", path: "src/format.ts" };
    const original = "export const formatted = 1;\r\n";
    const file = join(cwd, "src", "format.ts");
    await writeFile(file, original);
    const before = await captureMapEvidence(cwd, reference, reading, NOW);
    await writeFile(file, "export const formatted = 1;  \n");
    expect(await captureMapEvidence(cwd, reference, reading, NOW)).toEqual(before);
    expect(await captureMapEvidence(cwd, reference, reading, NOW, { expectedFingerprint: sourceFingerprint(original) }))
      .toMatchObject({ ok: false, refusal: { message: "src/format.ts: file changed since collection." } });
  });

  it("refuses edited dirty worktree bytes even when HEAD is unchanged", async () => {
    const reference: ReferenceAnchor = { kind: "file", path: "src/draft.ts" };
    const expectedFingerprint = sourceFingerprint("export const draft = 1;\n");
    const file = join(cwd, "src", "draft.ts");
    expect(await captureMapEvidence(cwd, reference, reading, NOW, { expectedFingerprint }))
      .toMatchObject({ ok: true, capture: { snapshot: { commit: stamp, clean: false } } });
    try {
      await writeFile(file, "export const draft = 2;\n");
      expect(await captureMapEvidence(cwd, reference, reading, NOW, { expectedFingerprint }))
        .toMatchObject({ ok: false, refusal: { message: "src/draft.ts: file changed since collection." } });
    } finally {
      await writeFile(file, "export const draft = 1;\n");
    }
  });

  it("distinguishes changed bytes that decode to the same UTF-8 text", async () => {
    const reference: ReferenceAnchor = { kind: "file", path: "src/bytes.txt" };
    const original = Buffer.from([0xff]);
    const file = join(cwd, "src", "bytes.txt");
    await writeFile(file, original);
    const expectedFingerprint = sourceFingerprint(original);
    expect(await captureMapEvidence(cwd, reference, reading, NOW, { expectedFingerprint })).toMatchObject({ ok: true });
    await writeFile(file, Buffer.from([0xfe]));
    expect(await captureMapEvidence(cwd, reference, reading, NOW, { expectedFingerprint }))
      .toMatchObject({ ok: false, refusal: { message: "src/bytes.txt: file changed since collection." } });
  });

  it("says so when the cited file is in no commit at all", async () => {
    const captured = await captureMapEvidence(cwd, { kind: "file", path: "src/scratch.ts" }, reading, NOW);
    expect(captured.ok && captured.capture.snapshot.clean).toBe(false);
  });

  it("does not call a file clean when git could not list the working tree", async () => {
    const blind = { ...reading, cleanliness: null };
    const captured = await captureMapEvidence(cwd, REFERENCES[0], blind, NOW);
    expect(captured.ok && captured.capture.snapshot.clean).toBe(false);
  });

  it.each<[string, ReferenceAnchor, string, string]>([
    ["a missing file", { kind: "file", path: "src/gone.ts" }, "unresolved", "src/gone.ts: file does not exist."],
    [
      "a symbol the file does not declare",
      { kind: "symbol", path: "src/plan.ts", symbol: "runEverything" },
      "unresolved",
      "src/plan.ts#runEverything: symbol does not resolve.",
    ],
    [
      "a line range past the end of the file",
      { kind: "lines", path: "src/plan.ts", lines: [400, 410] },
      "unresolved",
      "src/plan.ts#L400-410: line range does not resolve.",
    ],
    ["a path outside the source root", { kind: "file", path: "../outside.ts" }, "unresolved", "../outside.ts: unsafe path."],
  ])("refuses %s by name and captures nothing", async (_name, reference, code, message) => {
    expect(await captureMapEvidence(cwd, reference, reading, NOW)).toEqual({
      ok: false,
      refusal: { code, reference, message },
    });
  });

  it("refuses a symbol that names two declarations", async () => {
    const reference: ReferenceAnchor = { kind: "symbol", path: "src/plan.ts", symbol: "handle" };
    const captured = await captureMapEvidence(cwd, reference, reading, NOW);
    expect(captured.ok).toBe(false);
    if (captured.ok) return;
    expect(captured.refusal.code).toBe("ambiguous");
    expect(captured.refusal.message).toContain("src/plan.ts#handle: symbol is ambiguous");
  });

  it("refuses to read a snapshot where HEAD names no commit", async () => {
    const { createFakeGit } = await import("@/test/fake-git");
    const snapshot = await readSourceSnapshot(cwd, createFakeGit({}));
    expect(snapshot.ok).toBe(false);
    if (!snapshot.ok) expect(snapshot.message).toContain("HEAD could not be read");
  });

  describe("for one Feature", () => {
    it("captures that Feature's evidence and leaves every other entry as it was", async () => {
      const { map, features } = featureMapFixture();
      const result = await captureFeatureEvidence(map, features.plan.featureId, { cwd, reading, now: NOW });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const after = result.map;
      for (const feature of after.features) {
        const before = map.features.find((candidate) => candidate.featureId === feature.featureId)!;
        if (feature.featureId === features.plan.featureId) {
          expect(feature.evidence.map((entry) => entry.capture)).toEqual([
            expect.objectContaining({ state: "captured", capturedAt: NOW.toISOString() }),
            expect.objectContaining({ state: "captured", capturedAt: NOW.toISOString() }),
          ]);
          expect({ ...feature, evidence: before.evidence }).toEqual(before);
        } else {
          // The same object, not an equal copy: nothing about it was rebuilt.
          expect(feature).toBe(before);
        }
      }
      expect({ ...after, features: map.features }).toEqual(map);
      // The map handed in is not edited either.
      const handedIn = map.features.find((feature) => feature.featureId === features.plan.featureId)!;
      expect(handedIn.evidence[0].capture).toEqual({ state: "uncaptured" });
    });

    it("captures nothing of a Feature when one of its References is refused", async () => {
      const { map, features } = featureMapFixture();
      // The fixture's other Features cite files this source root does not hold.
      const result = await captureFeatureEvidence(map, features.read.featureId, { cwd, reading, now: NOW });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.refusals.map((refusal) => refusal.code)).toEqual(["unresolved"]);
    });

    it("captures only the entries a selection names", async () => {
      const { map, features } = featureMapFixture();
      const selection: ReferenceAnchor[] = [{ kind: "symbol", path: "src/plan.ts", symbol: "runBatch" }];
      const result = await captureFeatureEvidence(map, features.plan.featureId, {
        cwd,
        reading,
        now: NOW,
        selection,
      });
      const planOf = (from: typeof map) =>
        from.features.find((feature) => feature.featureId === features.plan.featureId)!;
      const evidence = result.ok && planOf(result.map).evidence;
      expect(evidence && evidence[0].capture.state).toBe("captured");
      // The entry the selection left out keeps the capture it held, untouched.
      expect(evidence && evidence[1]).toBe(planOf(map).evidence[1]);
    });
  });
});
