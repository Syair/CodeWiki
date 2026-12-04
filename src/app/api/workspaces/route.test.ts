import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scratchDir } from "@/test/scratch-dir";
import { addProject } from "@/lib/projects/registry";
import type { Workspace } from "@/lib/projects/workspaces";
import type { WorkspaceSearchAnswer } from "@/lib/wiki/workspace/workspace-search";
import { DELETE, GET, PATCH, POST } from "./route";
import { GET as SEARCH } from "./search/route";

let home = "";
let work = "";

const json = (method: string, body: unknown): Request =>
  new Request("http://localhost/api/workspaces", { method, body: JSON.stringify(body) });

const search = (id: string, query: string): Promise<Response> =>
  SEARCH(
    new Request(
      `http://localhost/api/workspaces/search?id=${encodeURIComponent(id)}&q=${encodeURIComponent(query)}`,
    ),
  );

/** A registered project with one Page whose prose mentions `word`. */
async function project(name: string, word: string): Promise<string> {
  const path = join(work, name);
  await mkdir(join(path, ".codewiki"), { recursive: true });
  await writeFile(
    join(path, ".codewiki", "sample.mdx"),
    [
      "---",
      `id: ${name.toUpperCase()}`,
      `title: ${name} overview`,
      "type: module",
      "generated_at_sha: abc1234",
      "references: []",
      "---",
      "",
      `# ${name} overview`,
      "",
      `This service handles the ${word} step.`,
      "",
    ].join("\n"),
    "utf8",
  );
  await addProject({ path });
  return path;
}

beforeEach(async () => {
  home = await scratchDir("workspaces-route-home-");
  work = await scratchDir("workspaces-route-work-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CODEWIKI_TARGET", work);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
});

describe("/api/workspaces", () => {
  it("creates, lists, renames and deletes a workspace", async () => {
    const frontend = await project("frontend", "checkout");

    const created = (await (await POST(json("POST", { name: "Shop", members: [frontend], location: join(work, "shop") }))).json()) as Workspace;
    expect(created.name).toBe("Shop");

    const renamed = await PATCH(json("PATCH", { id: created.id, name: "Store" }));
    expect(((await renamed.json()) as Workspace).name).toBe("Store");

    const listed = (await (await GET()).json()) as { workspaces: { workspace: Workspace }[] };
    expect(listed.workspaces.map((entry) => entry.workspace.name)).toEqual(["Store"]);

    expect((await DELETE(json("DELETE", { id: created.id }))).status).toBe(204);
    expect(((await (await GET()).json()) as { workspaces: unknown[] }).workspaces).toEqual([]);
  });

  it("answers 400 for a member that is not a registered project, and 404 for an unknown workspace", async () => {
    const refused = await POST(json("POST", { name: "Shop", members: [join(work, "never-added")], location: join(work, "shop") }));
    expect(refused.status).toBe(400);

    expect((await PATCH(json("PATCH", { id: "no-such-id", name: "x" }))).status).toBe(404);
    expect((await search("no-such-id", "checkout")).status).toBe(404);
  });

  it("moves a save location, refuses a relative one, and answers 409 for a search of a save location that is gone", async () => {
    const frontend = await project("frontend", "checkout");
    const refused = await POST(json("POST", { name: "Shop", members: [frontend], location: "shop" }));
    expect(refused.status).toBe(400);
    const created = (await (
      await POST(json("POST", { name: "Shop", members: [frontend], location: join(work, "shop") }))
    ).json()) as Workspace;

    const moved = await PATCH(json("PATCH", { id: created.id, location: join(work, "moved") }));
    expect(((await moved.json()) as Workspace).location).toBe(join(work, "moved"));
    expect(JSON.parse(await readFile(join(work, "moved", "workspace.json"), "utf8"))).toMatchObject({ name: "Shop" });
    // A move is a request of its own, never folded into a rename.
    expect((await PATCH(json("PATCH", { id: created.id, name: "x", location: join(work, "x") }))).status).toBe(400);

    await rm(join(work, "moved"), { recursive: true, force: true });
    const gap = await search(created.id, "checkout");
    expect(gap.status).toBe(409);
    expect(((await gap.json()) as { error: string }).error).toMatch(/is gone/);
    const listed = (await (await GET()).json()) as { workspaces: { gap: { kind: string } | null }[] };
    expect(listed.workspaces.map((entry) => entry.gap?.kind)).toEqual(["folder-missing"]);
  });

  it("searches only the members of the workspace the request names", async () => {
    const frontend = await project("frontend", "checkout");
    const backend = await project("backend", "checkout");
    // Registered, mentions the word, and in no workspace: never searched.
    await project("unrelated", "checkout");
    const created = (await (
      await POST(json("POST", { name: "Shop", members: [frontend, backend], location: join(work, "shop") }))
    ).json()) as Workspace;

    const response = await search(created.id, "checkout");

    expect(response.status).toBe(200);
    const answer = (await response.json()) as WorkspaceSearchAnswer;
    expect(answer.members.map((member) => member.name)).toEqual(["frontend", "backend"]);
    expect(answer.members.map((member) => member.pages.length)).toEqual([1, 1]);
  });
});
