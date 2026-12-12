import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { launchTarget } from "../../../../../bin/launch-environment.mjs";
import { selectExplicitTarget } from "../../../../../bin/select-target.mjs";
import { loadRegistry, addProject } from "@/lib/projects/registry";
import { newPageId } from "@/lib/wiki/page/id";
import { scratchDir } from "@/test/scratch-dir";
import { POST as register } from "../route";
import { POST as select } from "./route";

let root: string;
beforeEach(async () => {
  root = await scratchDir("launcher-registry-");
  vi.stubEnv("CODEWIKI_TEST_STATE_DIR", join(root, "state"));
  for (const name of ["cwd", "args", "env", "saved"]) {
    await mkdir(join(root, name, ".codewiki"), { recursive: true });
  }
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
});

const invoke = async (target: string) => selectExplicitTarget({
  url: "http://localhost", target, localToken: "test",
  fetchImpl: async (input, init) => {
    const url = String(input);
    const request = new Request(url, init);
    return url.endsWith("/current") ? select(request) : register(request);
  },
});

for (const saved of [false, true]) {
  it.each([
    ["args", "env", "args"],
    [null, "env", "env"],
    ["args", undefined, "args"],
    [null, undefined, "cwd"],
  ] as const)(`launches %s with env %s and saved default ${saved}`, async (arg, env, expected) => {
    const path = (name: string) => join(root, name);
    const { target } = launchTarget(arg && path(arg), env && path(env), path("cwd"));
    if (saved) {
      vi.stubEnv("CODEWIKI_TARGET", path("saved"));
      await loadRegistry();
    }
    vi.stubEnv("CODEWIKI_TARGET", target);
    // A dev server honors the saved default. The packaged launcher selects explicitly.
    expect((await loadRegistry()).currentPath).toBe(path(saved ? "saved" : expected));
    await invoke(target);
    expect((await loadRegistry()).currentPath).toBe(path(expected));
  });
}

it("refuses an ambiguous shared link before replacing a saved default", async () => {
  vi.stubEnv("CODEWIKI_TARGET", join(root, "saved"));
  const id = newPageId();
  for (const name of ["env", "args"]) {
    const path = join(root, name);
    await writeFile(join(path, ".codewiki", "policy.json"), JSON.stringify({ project: { id } }));
    await addProject({ path });
  }
  await expect(invoke(join(root, "args"))).rejects.toThrow(/409.*checkout/i);
  expect((await loadRegistry()).currentPath).toBe(join(root, "saved"));
});
