import { describe, expect, it } from "vitest";
import { fixedPlacement } from "@/lib/wiki/citations/evidence-placement";
import type { Frontmatter } from "@/lib/wiki/page/schema";
import {
  createRefreshEvidenceContext,
  sourceSnapshot,
} from "./refresh-evidence";

describe("refresh evidence context", () => {
  it("shares in-flight reads for concurrent snapshots of the same paths", async () => {
    const calls = new Map<string, number>();
    let active = 0;
    let peak = 0;
    const context = createRefreshEvidenceContext(fixedPlacement(), async (_cwd, path) => {
      calls.set(path, (calls.get(path) ?? 0) + 1);
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      return { kind: "ok", text: `source for ${path}` };
    });
    const frontmatter = {
      references: [
        { kind: "file", path: "src/a.ts" },
        { kind: "file", path: "src/b.ts" },
      ],
      capabilities: [],
    } as unknown as Frontmatter;

    const snapshots = await Promise.all(
      Array.from({ length: 20 }, () =>
        sourceSnapshot(frontmatter, "/repo", context),
      ),
    );

    expect(snapshots).toHaveLength(20);
    for (const snapshot of snapshots) expect(snapshot).toEqual(snapshots[0]);
    expect(calls).toEqual(
      new Map([
        ["src/a.ts", 1],
        ["src/b.ts", 1],
      ]),
    );
    expect(peak).toBe(1);
  });
});
