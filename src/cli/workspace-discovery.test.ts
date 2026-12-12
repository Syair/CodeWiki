import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { collisionMessage } from "../../bin/cli-commands.mjs";
import { EXIT } from "./io";
import { run } from "./main";

let root: string;
const send = vi.fn(() => { throw new Error("Unexpected network request"); });
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cw-discovery-"));
  vi.stubGlobal("fetch", send);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

async function cli(...args: string[]) {
  let stdout = "", stderr = "";
  const code = await run(["workspace-discovery", ...args], {
    cwd: root, env: {}, interactive: false, stdout: value => { stdout += value; }, stderr: value => { stderr += value; },
  });
  return { code, stdout, stderr };
}

it("lists both discovery actions and the cost of the selected Agent", async () => {
  const { code, stdout } = await cli("--help");
  expect(code).toBe(EXIT.ok);
  expect(stdout).toContain("start --agent");
  expect(stdout).toContain("read --run");
  expect(stdout).toMatch(/costs/);
  await mkdir(join(root, "workspace-discovery"));
  expect(collisionMessage(["workspace-discovery"], root)).toContain("workspace-discovery start --help");
});

it("never tries a default selection, a decision action or a caller-provided server", async () => {
  for (const argv of [
    [], ["approve"], ["read"], ["start"], ["read", "--run", "id", "--agent", "codex"],
    ["start", "--agent", "unknown"], ["start", "--agent", "codex", "--url", "http://localhost"],
    ["start", "--agent", "claude", "--approve"], ["read", "--run", "id", "unexpected"],
  ]) {
    expect((await cli(...argv)).code).toBe(EXIT.usage);
  }
  const missing = await cli("start", "--agent", "claude");
  expect(missing.stderr).toContain("CODEWIKI_WORKSPACE_DIR");
  expect(missing.stdout).toBe("");
  expect(send).not.toHaveBeenCalled();
});
