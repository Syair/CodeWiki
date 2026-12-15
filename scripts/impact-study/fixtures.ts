import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { contentHash } from "@/lib/code/hash";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace } from "@/lib/projects/workspaces";
import { TEST_STATE_DIR_ENV, userStateDir } from "@/lib/util/user-state";
import { FeatureMapSchema } from "@/lib/wiki/feature-map/schema";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import { featureMapPath, wikiPolicyPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import { testFeature, testMap } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import { sources, type StudyCase } from "./cases";

export { cases } from "./cases";

const exec = promisify(execFile);
const stamp = "2026-01-01T00:00:00Z";
const stableId = (i: number) => String(i).padStart(26, "0");

export type Fixture = {
  root: string;
  workspace: string;
  state: string;
  pins: Record<string, string>;
  diff: string;
  member: string;
  files: Record<string, string>;
  prepMs: number;
  mapMs: number;
  dispose: () => Promise<void>;
};

// All Git processes see only fresh fixture repositories and no user config.
function gitSession(root: string) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: join(root, "no-global-config"), GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp, GIT_TERMINAL_PROMPT: "0",
  });
  return async (cwd: string, ...args: string[]) => (await exec("git", [
    "-c", "user.email=fixture@example.test", "-c", "user.name=Study", "-c", "core.autocrlf=false",
    "-c", "core.filemode=false", ...args,
  ], { cwd, env })).stdout.trimEnd();
}

/** The study runs sequentially in a dedicated process. Never register a fixture in the user's profile. */
export async function materialize(spec: StudyCase<string>): Promise<Fixture> {
  const start = performance.now();
  const root = await scratchDir("cw-study-");
  const git = gitSession(root);
  const state = join(root, "state");
  const workspace = join(root, "saved");
  const dispose = () => rm(root, { recursive: true, force: true, maxRetries: 3 });
  const env = { [TEST_STATE_DIR_ENV]: state, CODEWIKI_TARGET: join(root, "unused") };
  const prior = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  try {
    Object.assign(process.env, env);
    if (userStateDir() !== state) throw new Error("Study requires a private registry.");
    const before = sources(spec, false);
    const pins: Record<string, string> = {};
    const paths: string[] = [];
    let diff = "";
    let mapMs = 0;
    for (const [index, repo] of spec.repos.entries()) {
      const path = join(root, repo.name);
      paths.push(path);
      const wiki = join(path, WIKI_DIR);
      await mkdir(wiki, { recursive: true });
      await writeFile(join(path, ".gitignore"), WIKI_DIR + "/\n");
      const scripts = Object.keys(repo.files);
      for (const file of [...scripts, "package.json"]) {
        const dest = join(path, file);
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, before[repo.name + "/" + file]);
      }
      await git(path, "init", "-q", "-b", "main", "--object-format=sha1");
      await git(path, "add", "-A");
      await git(path, "commit", "-qm", "Base");
      const base = pins[repo.name] = await git(path, "rev-parse", "HEAD");
      const mapStart = performance.now();
      await writeFile(wikiPolicyPath(wiki), JSON.stringify({ project: { id: stableId(index + 1) } }));
      if (!repo.missingMap) {
        // Exactly one neutral Feature per module, captured BEFORE the change.
        const features = scripts.map((file, i) => {
          const feature = testFeature(file, { files: [file] });
          feature.evidence[0].capture = {
            state: "captured", snapshot: { commit: base, clean: true },
            contentHash: contentHash(before[repo.name + "/" + file]), capturedAt: stamp,
          };
          return { ...feature, featureId: stableId(100 * (index + 1) + i) };
        });
        const map = FeatureMapSchema.parse({ ...testMap([]), mapId: stableId(index + 10), features });
        await writeFile(featureMapPath(wiki), serializeFeatureMap(map));
      }
      mapMs += performance.now() - mapStart;
      if (index === 0) {
        await writeFile(join(path, spec.file), spec.after + "\n");
        await git(path, "commit", "-qam", "Change");
        pins.change = await git(path, "rev-parse", "HEAD");
        diff = await git(path, "diff", "--no-ext-diff", base, pins.change) + "\n";
        if (spec.input !== "commits") await git(path, "switch", "--detach", "-q", base);
      }
      await addProject({ path });
    }
    await createWorkspace({ name: "Study", members: paths, location: workspace });
    // Freeze the exact files exposed to both arms. The tool has no free-form disk access.
    const files = sources(spec, spec.input === "commits");
    for (const file of Object.keys(files)) {
      if (await readFile(join(root, file), "utf8") !== files[file]) throw new Error("Checkout differs at " + file);
    }
    return { root, state, workspace, member: stableId(1), pins, diff, files, prepMs: performance.now() - start, mapMs, dispose };
  } catch (error) {
    await dispose();
    throw error;
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
