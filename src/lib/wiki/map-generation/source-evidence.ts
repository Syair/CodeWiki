/**
 * The budgeted evidence a Feature map proposal starts from: what the app says
 * it is (the README), what a user can run (commands), what a user can open
 * (screens and endpoints), where it starts (entry points) and how its source
 * is laid out.
 *
 * Deterministic, and it calls no Agent: it reads the tracked files git lists
 * and a few of them by name. Every section has its own character budget, and
 * a section that was cut says so. What was examined is returned beside the
 * text, because a Feature map records its checked scope: outside it, the
 * absence of a Feature means nothing.
 */

import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import type { GitPort } from "@/lib/git";

/** Characters each section may spend. Together they bound the prompt. */
const BUDGET = {
  readme: 6_000,
  commands: 3_000,
  surfaces: 6_000,
  entries: 1_500,
  tree: 5_000,
} as const;

/** How deep the source tree is listed. Deeper directories fold into their ancestor's count. */
const TREE_DEPTH = 3;

export type MapSourceEvidence = {
  /** The evidence as prompt text, one `##` section per kind. */
  text: string;
  /** What was examined, in the words a Feature map's `checkedScope` holds. */
  checked: string[];
  /** What the budget cut or the repository did not have. Each is a limit on the proposal. */
  limits: string[];
  /** The tracked files the evidence was drawn from. */
  fileCount: number;
};

export type MapSourceEvidenceResult =
  | { ok: true; evidence: MapSourceEvidence }
  /** Git could not list the files. An unlisted repository is unknown, never empty. */
  | { ok: false; message: string };

const README = /^readme(\.(md|mdx|markdown|txt|rst))?$/i;

/** A file a user opens or calls, by the conventions of the common web and app frameworks. */
const SURFACE = [
  /(^|\/)app\/(.*\/)?(page|route|layout)\.(tsx|jsx|ts|js|mdx)$/,
  /(^|\/)pages\/.+\.(tsx|jsx|ts|js|vue|svelte|mdx)$/,
  /(^|\/)routes?\/.+\.(tsx|jsx|ts|js|vue|svelte|py|rb|go)$/,
  /(^|\/)(screens|views)\/.+\.(tsx|jsx|ts|js|vue|svelte|swift|kt|dart)$/,
  /(^|\/)(controllers|handlers|endpoints)\/.+\.[a-z]+$/,
  /(^|\/)(cli|cmd|commands)\/.+\.[a-z]+$/,
  /(^|\/)bin\/[^/]+$/,
];

/** A file an app conventionally starts from. */
const ENTRY = /^(src\/)?(index|main|app|server|cli)\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|rb|java|kt|swift)$/;

const TEST_OR_GENERATED =
  /(^|\/)(node_modules|dist|build|out|coverage|vendor|__tests__|__mocks__|e2e|fixtures?)\/|\.(test|spec|stories)\.[a-z]+$|\.d\.ts$|\.snap$/;

const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte|py|go|rs|rb|java|kt|swift|dart|cs|php|c|cc|cpp|h|hpp)$/;

function clip(text: string, budget: number): { text: string; cut: boolean } {
  if (text.length <= budget) return { text, cut: false };
  // Cut at a line end so no line is shown in half.
  const slice = text.slice(0, budget);
  const end = slice.lastIndexOf("\n");
  return { text: end > 0 ? slice.slice(0, end) : slice, cut: true };
}

/** As many whole lines as fit the budget, and how many were left out. */
function fit(lines: readonly string[], budget: number): { lines: string[]; left: number } {
  const kept: string[] = [];
  let spent = 0;
  for (const line of lines) {
    if (spent + line.length + 1 > budget) break;
    kept.push(line);
    spent += line.length + 1;
  }
  return { lines: kept, left: lines.length - kept.length };
}

/** `path` is one git listed under `cwd`, so it names a file inside the source root. */
async function readText(cwd: string, path: string): Promise<string | null> {
  try {
    return await readFile(join(cwd, path), "utf8");
  } catch {
    return null;
  }
}

type PackageManifest = {
  name?: unknown;
  description?: unknown;
  bin?: unknown;
  main?: unknown;
  scripts?: unknown;
};

function commandLines(manifest: PackageManifest): string[] {
  const lines: string[] = [];
  if (typeof manifest.name === "string") lines.push(`name: ${manifest.name}`);
  if (typeof manifest.description === "string") lines.push(`description: ${manifest.description}`);
  if (typeof manifest.main === "string") lines.push(`main: ${manifest.main}`);
  const bin =
    typeof manifest.bin === "string"
      ? { [String(manifest.name ?? "bin")]: manifest.bin }
      : manifest.bin && typeof manifest.bin === "object"
        ? (manifest.bin as Record<string, unknown>)
        : {};
  for (const [name, target] of Object.entries(bin)) {
    if (typeof target === "string") lines.push(`bin ${name}: ${target}`);
  }
  if (manifest.scripts && typeof manifest.scripts === "object") {
    for (const [name, command] of Object.entries(manifest.scripts as Record<string, unknown>)) {
      if (typeof command === "string") lines.push(`script ${name}: ${command}`);
    }
  }
  return lines;
}

/** The source tree to {@link TREE_DEPTH}: each directory with the source files under it. */
function treeLines(files: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const file of files) {
    const parts = posix.dirname(file).split("/").filter((part) => part !== ".");
    const dir = parts.slice(0, TREE_DEPTH).join("/") || ".";
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([dir, count]) => `${dir}/ (${count} source file${count === 1 ? "" : "s"})`);
}

/**
 * Collect the evidence for one Feature map proposal from the source root
 * `cwd`. Reads nothing outside it and writes nothing.
 */
export async function collectMapSourceEvidence(input: {
  cwd: string;
  git: GitPort;
}): Promise<MapSourceEvidenceResult> {
  const listed = await input.git.listFiles(input.cwd);
  if (!listed.ok) {
    return {
      ok: false,
      message:
        "git could not list the files of this repository, so there is no source to propose a Feature map from.",
    };
  }
  const files = listed.value.filter((file) => !TEST_OR_GENERATED.test(file)).sort();
  const sections: string[] = [];
  const checked: string[] = [];
  const limits: string[] = [];

  const readmePath = files.find((file) => !file.includes("/") && README.test(file));
  const readme = readmePath ? await readText(input.cwd, readmePath) : null;
  if (readmePath && readme !== null) {
    const { text, cut } = clip(readme.trim(), BUDGET.readme);
    sections.push(`## README (${readmePath})\n\n${text}`);
    checked.push(cut ? `The first ${BUDGET.readme} characters of ${readmePath}` : readmePath);
    if (cut) limits.push(`${readmePath} was read only to its first ${BUDGET.readme} characters.`);
  } else {
    limits.push("The repository has no README at its root.");
  }

  const manifestSource = files.includes("package.json") ? await readText(input.cwd, "package.json") : null;
  let manifest: PackageManifest | null = null;
  if (manifestSource !== null) {
    try {
      const parsed: unknown = JSON.parse(manifestSource);
      if (parsed && typeof parsed === "object") manifest = parsed as PackageManifest;
    } catch {
      limits.push("package.json does not parse, so its commands were not read.");
    }
  }
  if (manifest) {
    const { lines, left } = fit(commandLines(manifest), BUDGET.commands);
    if (lines.length > 0) {
      sections.push(`## Commands (package.json)\n\n${lines.join("\n")}`);
      checked.push("The name, bin entries and scripts of package.json");
      if (left > 0) limits.push(`${left} package.json entries did not fit the budget.`);
    }
  } else if (manifestSource === null) {
    limits.push("The repository has no package.json at its root, so no commands were read from one.");
  }

  const surfaces = files.filter((file) => SURFACE.some((pattern) => pattern.test(file)));
  if (surfaces.length > 0) {
    const { lines, left } = fit(surfaces, BUDGET.surfaces);
    sections.push(`## Screens, endpoints and commands (by file convention)\n\n${lines.join("\n")}`);
    checked.push(`The paths of ${lines.length} screen, endpoint and command files`);
    if (left > 0) limits.push(`${left} screen, endpoint and command files did not fit the budget.`);
  } else {
    limits.push("No file matched a screen, endpoint or command convention.");
  }

  const entries = files.filter((file) => ENTRY.test(file));
  if (entries.length > 0) {
    const { lines } = fit(entries, BUDGET.entries);
    sections.push(`## Entry points\n\n${lines.join("\n")}`);
    checked.push(`The paths of ${lines.length} entry-point files`);
  }

  const sources = files.filter((file) => SOURCE.test(file));
  if (sources.length > 0) {
    const { lines, left } = fit(treeLines(sources), BUDGET.tree);
    sections.push(`## Source tree (to depth ${TREE_DEPTH})\n\n${lines.join("\n")}`);
    checked.push(`The directory layout of ${sources.length} source files, to depth ${TREE_DEPTH}`);
    if (left > 0) limits.push(`${left} source directories did not fit the budget.`);
  } else {
    limits.push("No source file was found among the tracked files.");
  }

  return {
    ok: true,
    evidence: { text: sections.join("\n\n"), checked, limits, fileCount: files.length },
  };
}
