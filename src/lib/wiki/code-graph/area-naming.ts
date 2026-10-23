/**
 * Round-1 area naming (ADR-0022, COD-38).
 *
 * The Louvain partition (COD-37) decides *which* files form each Area; an agent
 * decides the Area's *name and prose*. This module builds the naming prompt
 * (given each Area's files + the Survey as context) and converts the named
 * Areas into the existing `ProposedPage` shape — `type: overview`, forest roots —
 * so Round 1 reuses the established review + batch machinery (ADR-0011) rather
 * than a parallel pipeline.
 */

import { z } from "zod";
import type { Area } from "./cluster";
import type { GodNode } from "./god-nodes";
import type { ImportCycle } from "./cycles";
import type { BootstrapProposedPage } from "@/lib/wiki/planning/outline-schema";
import { TITLE_RULE_PROMPT, flagRunbookTitle } from "@/lib/wiki/links/title-rule";

export const AreaNameSchema = z.object({
  id: z.number().int().nonnegative(),
  title: z.string().min(1).max(80),
  purpose: z.string().min(1),
});
export const AreaNamesSchema = z.object({ areas: z.array(AreaNameSchema).min(1) });
export type AreaName = z.infer<typeof AreaNameSchema>;

/** Files shown per Area in the naming prompt — enough to characterize, capped. */
const DEFAULT_FILES_PER_AREA = 24;
/** File citations attached to each generated overview, capped. */
const DEFAULT_MAX_REFS = 20;
/** Cross-cutting signals (god nodes / cycles) shown in the naming prompt, capped. */
const DEFAULT_SIGNALS_LIMIT = 10;

function fileList(files: readonly string[], limit: number): string {
  const shown = files.slice(0, limit);
  const more = files.length - shown.length;
  return (
    shown.map((f) => `    - ${f}`).join("\n") +
    (more > 0 ? `\n    - …and ${more} more` : "")
  );
}

/**
 * Render the cross-cutting signals mined from the import graph (COD-50/51): the
 * load-bearing files and the import cycles. Advisory context for the namer — it
 * can foreground core abstractions in titles/overviews and flag tangled coupling
 * in an Area's purpose. Returns "" when there is nothing to show.
 */
function signalsBlock(
  godNodes: readonly GodNode[],
  cycles: readonly ImportCycle[],
  limit: number,
): string {
  const parts: string[] = [];
  if (godNodes.length > 0) {
    const rows = godNodes
      .slice(0, limit)
      .map((g) => `- ${g.file} (imported by ${g.inDegree})`)
      .join("\n");
    parts.push(
      `**Load-bearing files** — the most-connected files; likely core abstractions everything flows through. Give the Area that owns each its due weight and foreground it in that Area's overview.\n\n${rows}`,
    );
  }
  if (cycles.length > 0) {
    const rows = cycles
      .slice(0, limit)
      .map((c) => `- ${[...c, c[0]].join(" → ")}`)
      .join("\n");
    parts.push(
      `**Tangled coupling** — circular imports (these modules import each other). Where one sits inside an Area, note the coupling in that Area's purpose.\n\n${rows}`,
    );
  }
  if (parts.length === 0) return "";
  return `## Cross-cutting signals (advisory — from the import graph)\n\n${parts.join("\n\n")}\n\n`;
}

/**
 * Build the prompt that asks the agent to name each Area (the partition is
 * fixed; the agent supplies a topic-noun title + a one-line purpose).
 */
export function buildAreaNamingPrompt(input: {
  areas: Area[];
  survey: string;
  /** Load-bearing files mined from the import graph (COD-51), advisory context. */
  godNodes?: GodNode[];
  /** Import cycles mined from the import graph (COD-50), advisory context. */
  cycles?: ImportCycle[];
  filesPerArea?: number;
  validationErrors?: string[];
}): string {
  const perArea = input.filesPerArea ?? DEFAULT_FILES_PER_AREA;
  const retryBlock =
    input.validationErrors && input.validationErrors.length > 0
      ? `\n\n---\n\nYour previous attempt had these problems:\n\n${input.validationErrors
          .map((e) => `- ${e}`)
          .join("\n")}\n\nRegenerate the JSON, fixing them. Respond with the fenced JSON block only.`
      : "";
  const areaBlocks = input.areas
    .map(
      (a) =>
        `### Area ${a.id} (${a.files.length} files)\n${fileList(a.files, perArea)}`,
    )
    .join("\n\n");
  const signals = signalsBlock(input.godNodes ?? [], input.cycles ?? [], DEFAULT_SIGNALS_LIMIT);

  return `You are naming the subsystems of a codebase for CodeWiki. A structural analysis has already **partitioned the source files into Areas** (communities of files that import each other). You do NOT decide the partition — it is fixed. Your job is to give each Area a human title and a one-line purpose.

## Survey (context — what this codebase is)

${input.survey}

## Areas (fixed partition — name each one)

${areaBlocks}

${signals}## Your task

For **each** Area above, emit a JSON object with:

- **id** — the Area's number, exactly as shown.
- **title** — ${TITLE_RULE_PROMPT}
- **purpose** — one sentence: what this subsystem is responsible for, for a reviewer deciding whether the name fits.

If two Areas clearly describe the same subsystem, still name each one (you may note a suggested merge in its purpose) — do not drop or renumber Areas.

## Output discipline (strict)

Respond with **ONLY a single fenced JSON code block**. No prose before or after.

\`\`\`json
{
  "areas": [
    { "id": 0, "title": "Page generation", "purpose": "Surveys the codebase and writes wiki pages from agent output." }
  ]
}
\`\`\`

Make sure the JSON parses, with no trailing commas.${retryBlock}`;
}

/** Reasons any named Area's title violates the topic-noun rule (COD-35). */
export function validateAreaNames(names: AreaName[]): string[] {
  return names
    .map((n) => {
      const reason = flagRunbookTitle(n.title);
      return reason ? `Area ${n.id} title "${n.title}": ${reason}` : null;
    })
    .filter((x): x is string => x !== null);
}

/**
 * Convert named Areas into `ProposedPage`s — `overview` roots whose `topic`
 * instructs the per-page generator to write a subsystem overview citing the
 * Area's files. Areas without a matching name are skipped.
 */
export function areasToProposedPages(
  areas: Area[],
  names: AreaName[],
  opts: { maxRefs?: number } = {},
): BootstrapProposedPage[] {
  const maxRefs = opts.maxRefs ?? DEFAULT_MAX_REFS;
  const byId = new Map(names.map((n) => [n.id, n]));

  const pages: BootstrapProposedPage[] = [];
  for (const area of areas) {
    const name = byId.get(area.id);
    if (!name) continue;
    pages.push({
      title: name.title,
      type: "overview",
      purpose: name.purpose,
      topic: `Write a subsystem overview for the "${name.title}" area of this codebase — the files below import each other and form one part of the system. Orient a new reader: what this subsystem is responsible for, its main moving parts, and how they fit together. Cite the most important files. Close with a short "In this section" index noting the detail pages that will live under this area. Keep it to 2-4 short paragraphs. Files in this area:\n${area.files
        .slice(0, maxRefs)
        .map((f) => `- ${f}`)
        .join("\n")}`,
      candidate_references: area.files
        .slice(0, maxRefs)
        .map((path) => ({ kind: "file" as const, path })),
      // Keep the reviewer-facing candidate list bounded, but carry the full
      // mechanical jurisdiction to the publication seam (COD-150).
      area_files: [...new Set(area.files)].sort(),
    });
  }
  return pages;
}
