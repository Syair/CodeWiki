import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const run = promisify(execFile);
const launcher = fileURLToPath(new URL("./codewiki.mjs", import.meta.url));

// A leading separator is absolute on POSIX. On Windows it leaves the drive implicit.
it.skipIf(process.platform !== "win32")("rejects a Windows current-drive root at launcher entry", async () => {
  await expect(run(process.execPath, [launcher, "--help"], {
    env: { ...process.env, CODEWIKI_TEST_STATE_DIR: "\\t\\cw-state" },
  })).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("fully qualified Windows path") });
});

it.skipIf(process.platform !== "win32")("accepts drive-qualified and UNC overrides on Windows", async () => {
  for (const path of ["C:\\t\\cw-state", "\\\\server\\share\\cw-state"]) {
    await expect(run(process.execPath, [launcher, "--help"], {
      env: { ...process.env, CODEWIKI_TEST_STATE_DIR: path },
    })).resolves.toMatchObject({ stdout: expect.stringContaining("Usage:") });
  }
});
