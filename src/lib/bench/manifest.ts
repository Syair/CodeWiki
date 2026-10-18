/**
 * Loading and validating the benchmark manifest (COD-205).
 *
 * The manifest is the environment half of a run's identity: it holds the
 * anchor sha, every case's gold, and each diff case's sha pair. It lives at
 * HEAD rather than inside the anchored worktree, because gold is authored by
 * a person and is not a property of the commit being measured.
 *
 * The gold precheck below exists because of how eval harnesses actually fail.
 * `.codewiki/` is version-controlled and churns — Pages get renamed, merged,
 * and consolidated away. A gold reference to a Page that no longer exists does
 * not crash: it silently scores zero, and reads as "the Agent got worse". A
 * silent invalidation is far more dangerous than a loud one, so a missing gold
 * Page stops the run with a message naming the case and the id.
 */

import { readFile } from "node:fs/promises";

import { parse as parseYaml } from "yaml";
import { z } from "zod";

import { listPageFiles, parseFrontmatterScalars, readPage } from "@/lib/wiki/page/read";

import type { BenchCase, BenchCaseSet, BenchManifest, GoldPageId } from "./types";

/** Abbreviated-or-full git object name; mirrors the GitPort's own guard. */
const shaSchema = z
  .string()
  .regex(/^[0-9a-f]{4,64}$/i, "must be a hex git object name (4–64 chars)");

const caseSetSchema = z.enum(["smoke", "blessed"]);

const symbolRefSchema = z.object({
  path: z.string().min(1),
  symbol: z.string().min(1),
});

const pageIdSchema = z.string().min(1);

function goldBucket<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    required: z.array(item).default([]),
    acceptable: z.array(item).default([]),
  });
}

const caseBase = {
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/, "must be a lowercase kebab-case identity"),
  sets: z.array(caseSetSchema).min(1),
};

const qaCaseSchema = z.object({
  ...caseBase,
  workflow: z.literal("qa"),
  question: z.string().min(1),
  gold: z.object({ pages: goldBucket(pageIdSchema) }),
});

const flowCaseSchema = z.object({
  ...caseBase,
  workflow: z.literal("flow"),
  topic: z.string().min(1),
  gold: z.object({ references: goldBucket(symbolRefSchema) }),
});

const diffCaseSchema = z.object({
  ...caseBase,
  workflow: z.literal("diff"),
  shaBefore: shaSchema,
  shaAfter: shaSchema,
  gold: z.object({
    affectedPages: z.array(pageIdSchema).default([]),
    referencesAfter: z.object({
      mustContain: z.array(symbolRefSchema).default([]),
      mustNotContain: z.array(symbolRefSchema).default([]),
    }),
  }),
});

const caseSchema = z.discriminatedUnion("workflow", [
  qaCaseSchema,
  flowCaseSchema,
  diffCaseSchema,
]);

const manifestSchema = z.object({
  version: z.literal(1),
  anchor: shaSchema,
  scorerVersion: z.number().int().positive(),
  cases: z.array(caseSchema).min(1),
});

/** A manifest that failed validation, with a message meant for a terminal. */
export class ManifestError extends Error {}

/**
 * Parse and validate manifest YAML.
 *
 * Duplicate case ids are rejected here rather than at use: two cases sharing
 * an id would silently merge in aggregation, reporting one case with 2N trials
 * and no sign that anything was lost.
 */
export function parseManifest(yamlText: string): BenchManifest {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (err) {
    throw new ManifestError(`manifest is not valid YAML: ${(err as Error).message}`);
  }

  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) {
    const lines = parsed.error.issues.map(
      (i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`,
    );
    throw new ManifestError(`manifest failed validation:\n${lines.join("\n")}`);
  }

  const seen = new Set<string>();
  for (const c of parsed.data.cases) {
    if (seen.has(c.id)) {
      throw new ManifestError(
        `duplicate case id "${c.id}" — ids are the stable identity results are compared on`,
      );
    }
    seen.add(c.id);
  }

  return parsed.data as BenchManifest;
}

export async function loadManifest(path: string): Promise<BenchManifest> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ManifestError(`no manifest at ${path}`);
    }
    throw err;
  }
  return parseManifest(text);
}

/** The cases belonging to one case set, in manifest order. */
export function selectCases(
  manifest: BenchManifest,
  set: BenchCaseSet,
): BenchCase[] {
  return manifest.cases.filter((c) => c.sets.includes(set));
}

/** Every gold Page id a case depends on, whatever its workflow. */
export function goldPageIds(c: BenchCase): GoldPageId[] {
  if (c.workflow === "qa") {
    return [...c.gold.pages.required, ...c.gold.pages.acceptable];
  }
  if (c.workflow === "diff") return [...c.gold.affectedPages];
  return [];
}

/** Page id → slug for every readable Page in a wiki directory. */
export async function readPageIds(
  wikiDir: string,
): Promise<Map<GoldPageId, string>> {
  const { slugs } = await listPageFiles(wikiDir);
  const ids = new Map<GoldPageId, string>();
  for (const slug of slugs) {
    const page = await readPage(slug, wikiDir);
    if (!page) continue;
    const id = parseFrontmatterScalars(page.source).id;
    if (id) ids.set(id, slug);
  }
  return ids;
}

/**
 * The commit a case's gold Pages live at.
 *
 * A `diff` case carries its own pair, and its gold describes the wiki as it
 * stood *before* the change — which may be many Pages ago. Checking it against
 * the manifest anchor would report a Page consolidated away since then as a
 * missing gold reference, blocking a case whose gold is perfectly sound.
 */
export function caseAnchor(manifest: BenchManifest, benchCase: BenchCase): string {
  return benchCase.workflow === "diff" ? benchCase.shaBefore : manifest.anchor;
}

/** Cases grouped by the commit their gold must be verified against. */
export function casesByAnchor(
  manifest: BenchManifest,
  cases: readonly BenchCase[],
): Map<string, BenchCase[]> {
  const groups = new Map<string, BenchCase[]>();
  for (const benchCase of cases) {
    const sha = caseAnchor(manifest, benchCase);
    const group = groups.get(sha);
    if (group) group.push(benchCase);
    else groups.set(sha, [benchCase]);
  }
  return groups;
}

export type GoldGap = { caseId: string; pageId: GoldPageId };

/**
 * Verify every gold Page id still resolves in the anchored wiki.
 *
 * Returns the gaps rather than throwing, so a caller can report all of them at
 * once — re-anchoring typically breaks several cases together, and fixing them
 * one error message at a time is miserable.
 */
export async function precheckGold(
  cases: readonly BenchCase[],
  wikiDir: string,
): Promise<GoldGap[]> {
  const known = await readPageIds(wikiDir);
  const gaps: GoldGap[] = [];
  for (const c of cases) {
    for (const pageId of goldPageIds(c)) {
      if (!known.has(pageId)) gaps.push({ caseId: c.id, pageId });
    }
  }
  return gaps;
}

/** Render gaps as the actionable message the runner exits with. */
export function describeGoldGaps(gaps: readonly GoldGap[], anchor: string): string {
  const lines = gaps.map(
    (g) => `  case "${g.caseId}": gold Page ${g.pageId} is not in the wiki at ${anchor}`,
  );
  return [
    `${gaps.length} gold Page reference(s) no longer resolve.`,
    ...lines,
    "",
    "Pages are renamed, merged, and consolidated away as the wiki evolves.",
    "Re-annotate the affected cases, or move the anchor and re-annotate all gold.",
  ].join("\n");
}
