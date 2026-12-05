import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scratchDir } from "@/test/scratch-dir";
import { EXIT, type CliIo } from "./io";
import { run } from "./main";

/**
 * `codewiki workspace-map` against a real save location (COD-289): a folder
 * with a `workspace.json` and no registry behind it. The home dir, where the
 * save location's lock lives, is a throwaway; scripts/cli-bundle.test.ts
 * runs the same command through the packaged bundle.
 */
let dir = "";
let saved = "";

beforeEach(async () => {
  dir = await scratchDir("codewiki-workspace-map-cli-");
  saved = join(dir, "saved");
  await mkdir(saved);
  await mkdir(join(dir, "repo", ".codewiki"), { recursive: true });
  await writeFile(
    join(saved, "workspace.json"),
    JSON.stringify({ version: 1, id: "ws1", name: "Shop", members: [], createdAt: "2026-12-04T00:00:00.000Z" }),
  );
  await writeFile(
    join(dir, "connection.json"),
    JSON.stringify({ from: { external: "sqs:orders" }, to: { projectId: PROJECT, featureId: FEATURE }, verb: "triggers" }),
  );
  vi.stubEnv("HOME", join(dir, "home"));
  vi.stubEnv("USERPROFILE", join(dir, "home"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

const PROJECT = "01J00000000000000000000001";
const FEATURE = "01J00000000000000000000002";

/** Through the CLI's dispatcher, which turns a refusal into its exit status; a file stands in for stdin. */
async function cli(argv: string[], opts: { env?: Record<string, string> } = {}) {
  let stdout = "";
  let stderr = "";
  const io: CliIo = {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    cwd: dir,
    env: { CODEWIKI_WORKSPACE_DIR: saved, ...opts.env },
    interactive: false,
  };
  const code = await run(["workspace-map", ...argv, "--source", "repo"], io);
  return { code, stdout, stderr };
}

const fileJson = async () => JSON.parse(await readFile(join(saved, "workspace-map.json"), "utf8"));

describe("codewiki workspace-map", () => {
  it("is a configuration error with no save location, naming both ways to give one", async () => {
    const result = await cli(["show"], { env: { CODEWIKI_WORKSPACE_DIR: "" } });
    expect(result.code).toBe(EXIT.config);
    expect(result.stderr).toContain("Set --workspace or CODEWIKI_WORKSPACE_DIR");
    const relative = await cli(["show"], { env: { CODEWIKI_WORKSPACE_DIR: "saved" } });
    expect(relative.code).toBe(EXIT.config);
    expect(relative.stderr).toContain("CODEWIKI_WORKSPACE_DIR must be the absolute path");
    const notOne = await cli(["show", "--workspace", "repo"]);
    expect(notOne.code).toBe(EXIT.config);
    expect(notOne.stderr).toContain("--workspace does not name a Workspace save location");
  });

  it("adds an External and a Connection headless, each unverified, and shows them", async () => {
    const added = await cli(["external", "add", "sqs:orders", "--kind", "queue", "--name", "Orders queue", "--json"]);
    expect(added.code).toBe(EXIT.ok);
    expect(JSON.parse(added.stdout)).toMatchObject({ key: "sqs:orders", externals: [{ key: "sqs:orders", unverified: true }] });

    const connection = await cli(["connection", "add", "connection.json"]);
    expect(connection.code).toBe(EXIT.ok);
    expect(connection.stdout).toMatch(/^The Connection [0-9A-HJKMNP-TV-Z]{26} was added\. It is marked unverified/);
    const connectionId = (await fileJson()).connections[0].connectionId as string;

    await writeFile(join(dir, "note.json"), JSON.stringify({ note: "Within a minute." }));
    const edited = await cli(["connection", "edit", connectionId, "note.json"]);
    expect(edited.code).toBe(EXIT.ok);
    expect((await fileJson()).connections).toEqual([
      expect.objectContaining({ connectionId, verb: "triggers", note: "Within a minute.", unverified: true }),
    ]);

    const shown = await cli(["show"]);
    expect(shown.code).toBe(EXIT.ok);
    expect(shown.stdout).toContain("sqs:orders  Orders queue (queue)  (unverified)");
    expect(shown.stdout).toContain(`${connectionId}  Orders queue triggers Feature ${FEATURE} of project ${PROJECT}  (unverified)`);
    const json = JSON.parse((await cli(["--json"])).stdout);
    expect(json).toMatchObject({ status: "ok", unverified: { externals: 1, connections: 1 } });

    // A stale --base is refused and changes nothing.
    const stale = await cli(["connection", "remove", connectionId, "--base", "none"]);
    expect(stale.code).toBe(EXIT.refused);
    const removed = await cli(["connection", "remove", connectionId, "--base", json.revision]);
    expect(removed.code).toBe(EXIT.ok);
    expect((await fileJson()).connections).toEqual([]);
  });

  it("refuses to remove an entry a person approved, exiting refused", async () => {
    await writeFile(
      join(saved, "workspace-map.json"),
      `${JSON.stringify({ schemaVersion: 3, externals: [{ key: "stripe", kind: "third-party-api", name: "Stripe", note: "" }], connections: [] }, null, 2)}\n`,
    );
    const refused = await cli(["external", "remove", "stripe"]);
    expect(refused.code).toBe(EXIT.refused);
    expect(refused.stderr).toContain("a person removes it, in the app");
    expect((await fileJson()).externals).toHaveLength(1);
    expect((await cli(["external", "edit", "stripe", "--note", "Payments."])).code).toBe(EXIT.ok);
    expect((await fileJson()).externals[0]).toMatchObject({ unverified: true });
  });

  it("refuses a malformed line before it reads anything", async () => {
    for (const argv of [
      ["external", "rename", "x"],
      ["external", "add"],
      ["external", "remove", "x", "--name", "X"],
      ["connection", "add"],
      ["connection", "edit", "only-an-id"],
      ["connection", "add", "connection.json", "--kind", "queue"],
      ["show", "extra"],
      ["externals"],
    ]) {
      expect((await cli(argv)).code).toBe(EXIT.usage);
    }
  });
});
