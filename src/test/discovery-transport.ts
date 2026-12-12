import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace } from "@/lib/projects/workspaces";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import { featureMapPath, wikiPolicyPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import { workspaceMapPath } from "@/lib/wiki/workspace/workspace-map-store";
import { testFeature, testMap } from "./feature-map";

/** Call only after selecting a scratch CodeWiki state directory. */
export async function discoveryFixture(root: string) {
  const members = [];
  for (const [name, file, source, goal] of [
    ["web", "Client.ts", 'fetch("/orders");', "Place order"],
    ["api", "Server.js", 'app.get("/orders", orders);', "Accept order"],
  ] as const) {
    const path = join(root, name);
    const wiki = join(path, WIKI_DIR);
    const id = String(members.length + 1).padStart(26, "0");
    await mkdir(wiki, { recursive: true });
    await writeFile(wikiPolicyPath(wiki), JSON.stringify({ project: { id } }));
    await writeFile(join(path, file), source + "\n");
    await writeFile(featureMapPath(wiki), serializeFeatureMap(testMap([{
      ...testFeature(goal),
      evidence: [{ reference: { kind: "lines", path: file, lines: [1, 1] }, capture: { state: "uncaptured" } }],
    }])));
    await addProject({ path, name });
    members.push(path);
  }
  const location = join(root, "saved");
  const workspace = await createWorkspace({ name: "Shop", members, location });
  const map = workspaceMapPath(location);
  const original = '{ "schemaVersion": 1, "externals": [] }\r\n';
  await writeFile(map, original);
  return { workspace, location, map, original, members };
}
