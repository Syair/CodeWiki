import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { addProject, setCurrentProject } from "@/lib/projects/registry";
import { createWorkspace } from "@/lib/projects/workspaces";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import { featureMapPath, wikiPolicyPath } from "@/lib/wiki/store/layout";
import { testFeature, testMap } from "@/test/feature-map";

const exec = promisify(execFile);
export const transportRoute = "app/api/orders/route.ts";
export const transportSecret = "transport-fixture-private-value";

const projectId = (serial: number) => String(serial).padStart(26, "0");

async function git(cwd: string, ...args: string[]) {
  return (await exec("git", [
    "-c", "user.email=fixture@example.test", "-c", "user.name=Fixture",
    "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args,
  ], { cwd })).stdout;
}

async function write(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

/** Real Git checkouts and app registrations, isolated in the caller's temporary user state. */
export async function createImpactTransportFixture(root: string) {
  const original = `export function GET() { return new Response("${transportSecret}"); }\n`;
  const provider = join(root, "provider");
  const consumer = join(root, "consumer");
  const outside = join(root, "outside");
  const providerFeature = testFeature("Serve orders", { files: [transportRoute] });
  const consumerFeature = testFeature("Load orders", { files: ["client.ts"] });
  const projects: { path: string; files: Record<string, string>; features: Feature[] }[] = [
    { path: provider, files: { [transportRoute]: original, "package.json": '{"name":"@demo/orders"}' }, features: [providerFeature] },
    { path: consumer, files: {
      "client.ts": 'export const load = () => fetch("/api/orders");\n',
      "package.json": JSON.stringify({ name: "@demo/consumer", dependencies: { "@demo/orders": `https://private.invalid/${transportSecret}` } }),
    }, features: [consumerFeature] },
    { path: outside, files: { "outside.ts": "export const unrelated = true;\n" }, features: [] },
  ];
  for (const [index, project] of projects.entries()) {
    const wiki = join(project.path, ".codewiki");
    await write(join(project.path, ".gitignore"), ".codewiki/\n");
    for (const [file, text] of Object.entries(project.files)) await write(join(project.path, file), text);
    await write(wikiPolicyPath(wiki), JSON.stringify({ project: { id: projectId(index + 1) } }));
    await write(featureMapPath(wiki), serializeFeatureMap(testMap(project.features)));
    await git(project.path, "init", "--quiet", "--initial-branch=main");
    await git(project.path, "add", "-A");
    await git(project.path, "commit", "--quiet", "--no-verify", "-m", "Fixture");
    await addProject({ path: project.path });
  }
  const base = (await git(provider, "rev-parse", "HEAD")).trim();
  await write(join(provider, transportRoute), original.replace("new Response(", "Response.json("));
  await git(provider, "add", "-A");
  await git(provider, "commit", "--quiet", "--no-verify", "-m", "Change orders");
  const head = (await git(provider, "rev-parse", "HEAD")).trim();
  const diff = await git(provider, "diff", "--no-ext-diff", "--no-textconv", base, head);
  const location = join(root, "saved");
  const workspace = await createWorkspace({ name: "Orders", members: [consumer, provider], location });
  await setCurrentProject(outside);
  return { provider, consumer, outside, location, workspace, base, head, diff, providerFeature, member: projectId(1), outsideId: projectId(3) };
}
