import { afterEach, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { legacyRegistryHome } from "@/test/legacy-registry";

describe("consolidation marker", () => {
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  it("keeps the marker an old-format registry stored on the project record", async () => {
    const legacy = await legacyRegistryHome({
      lastConsolidatedPageCount: 7,
      lastConsolidatedAt: "2026-01-01T00:00:00.000Z",
    });
    cleanup = legacy.cleanup;
    const { readConsolidationMarker } = await import("./consolidation-marker");

    expect(await readConsolidationMarker(legacy.projectDir)).toEqual({
      pageCount: 7,
      at: "2026-01-01T00:00:00.000Z",
    });
    const record = JSON.parse(await readFile(legacy.configPath, "utf8")).projects[0];
    expect(record).not.toHaveProperty("lastConsolidatedPageCount");
    expect(record).not.toHaveProperty("lastConsolidatedAt");
  });

  it("is absent before the first consolidation and advances when marked", async () => {
    const legacy = await legacyRegistryHome({});
    cleanup = legacy.cleanup;
    const { markConsolidated, readConsolidationMarker } = await import("./consolidation-marker");

    expect(await readConsolidationMarker(legacy.projectDir)).toBeNull();
    const marked = await markConsolidated(legacy.projectDir, 12);
    expect(marked.pageCount).toBe(12);
    expect(await readConsolidationMarker(legacy.projectDir)).toEqual(marked);
  });
});
