import { describe, expect, it, vi } from "vitest";
import { atomicReplace } from "./atomic-file";

describe("atomicReplace", () => {
  it("removes its staging file when publish fails", async () => {
    const writeFile = vi.fn(async () => {});
    const rename = vi.fn(async () => {
      throw new Error("rename failed");
    });
    const unlink = vi.fn(async () => {});

    await expect(
      atomicReplace("/wiki/index.json", "{}\n", {
        writeFile,
        rename,
        unlink,
        randomId: () => "test-id",
      }),
    ).rejects.toThrow("rename failed");

    expect(writeFile).toHaveBeenCalledWith(
      "/wiki/index.json.test-id.tmp",
      "{}\n",
      "utf8",
    );
    expect(unlink).toHaveBeenCalledWith("/wiki/index.json.test-id.tmp");
  });
});
