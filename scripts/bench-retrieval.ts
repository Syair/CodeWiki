/**
 * The offline retrieval study (COD-207).
 *
 *   pnpm bench:retrieval [--budget TOKENS] [--strategy S]... [--manifest PATH]
 *
 * Checks out the manifest's anchor, derives known-answer queries from its
 * wiki (`src/lib/bench/retrieval-eval.ts`), and runs every strategy through
 * the shared EvidencePack selection. It makes no Agent call and writes JSON
 * under bench/local/ (gitignored). The Markdown table goes to stdout.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";

import { withAnchor } from "@/lib/bench/anchor";
import { loadManifest } from "@/lib/bench/manifest";
import {
  RETRIEVAL_QUERY_TYPES,
  deriveRetrievalQueries,
  evaluateQuery,
  renderRetrievalStudy,
  retrievalMetrics,
  studyConfig,
  type QueryResult,
  type RetrievalQueryType,
} from "@/lib/bench/retrieval-eval";
import {
  HASHED_SUBWORD_EMBEDDER,
  RETRIEVAL_STRATEGIES,
  STRATEGY_IDENTITY,
  isRetrievalStrategy,
  semanticIndex,
  type RetrievalStrategy,
} from "@/lib/evidence/retrieval";
import { loadWikiSections } from "@/lib/evidence/wiki-candidates";
import { loadWikiPages } from "@/lib/wiki/wiki-pages";

type Args = { budget: number; strategies: RetrievalStrategy[]; manifest: string };

function parseArgs(argv: readonly string[]): Args {
  const args: Args = { budget: 8_000, strategies: [], manifest: join("bench", "manifest.yaml") };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    i += 1;
    if (flag === "--budget") args.budget = Number(value);
    else if (flag === "--manifest") args.manifest = value;
    else if (flag === "--strategy" && isRetrievalStrategy(value)) args.strategies.push(value);
    else throw new Error(`unknown or invalid flag ${flag} ${value}`);
  }
  if (!Number.isInteger(args.budget) || args.budget < 1) throw new Error("--budget must be a positive integer");
  if (!args.strategies.length) args.strategies = [...RETRIEVAL_STRATEGIES];
  return args;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = process.cwd();
  const manifest = await loadManifest(join(repoRoot, args.manifest));
  const config = studyConfig(args.budget);

  const study = await withAnchor(repoRoot, manifest.anchor, async (anchor) => {
    const pages = await loadWikiPages(anchor.wikiDir);
    const { sections, wikiDigest } = await loadWikiSections(anchor.wikiDir);
    const corpus = { sections, digest: wikiDigest };
    const slugById = new Map(pages.flatMap((page) => (page.id ? [[page.id, page.slug] as const] : [])));

    const queries = deriveRetrievalQueries(
      pages.flatMap((page) =>
        page.frontmatter
          ? [
              {
                slug: page.slug,
                purpose: page.frontmatter.purpose ?? null,
                capabilities: page.frontmatter.capabilities.map((c) => ({ symbol: c.symbol, purpose: c.purpose })),
                symbols: page.frontmatter.references.flatMap((r) => (r.kind === "symbol" ? [r.symbol] : [])),
              },
            ]
          : [],
      ),
      manifest.cases.flatMap((c) =>
        c.workflow === "qa"
          ? [
              {
                id: c.id,
                question: c.question,
                gold: [...c.gold.pages.required, ...(c.gold.pages.acceptable ?? [])].flatMap((id) => {
                  const slug = slugById.get(id);
                  return slug ? [slug] : [];
                }),
              },
            ]
          : [],
      ),
    );

    // Index build time on its own, against an empty cache, before any query reuses it.
    const indexStarted = performance.now();
    semanticIndex(corpus, HASHED_SUBWORD_EMBEDDER, new Map());
    const indexBuildMs = performance.now() - indexStarted;

    const results: Record<string, QueryResult[]> = {};
    for (const strategy of args.strategies) {
      results[strategy] = queries.map((query) => evaluateQuery(strategy, corpus, query, { config }));
    }
    return { anchor: manifest.anchor, wikiDigest, sections: sections.length, queries, results, indexBuildMs };
  });

  const rows = args.strategies.flatMap((strategy) => {
    const results = study.results[strategy];
    const byType = RETRIEVAL_QUERY_TYPES.map((type) => ({
      strategy,
      type: type as RetrievalQueryType | "all",
      metrics: retrievalMetrics(results.filter((r) => r.query.type === type)),
    }));
    return [...byType, { strategy, type: "all" as const, metrics: retrievalMetrics(results) }];
  });

  const counts = RETRIEVAL_QUERY_TYPES.map(
    (type) => `${type} ${study.queries.filter((q) => q.type === type).length}`,
  ).join(" · ");
  console.log(
    [
      `anchor     ${study.anchor} · wiki ${study.wikiDigest} · ${study.sections} sections`,
      `queries    ${counts}`,
      `selection  ${args.budget} tokens · ${config.maxItems} items · ${config.overflow}`,
      `strategies ${args.strategies.map((s) => `${STRATEGY_IDENTITY[s].name}@${STRATEGY_IDENTITY[s].version}`).join(", ")}`,
      `index      ${HASHED_SUBWORD_EMBEDDER.model}@${HASHED_SUBWORD_EMBEDDER.version} built in ${study.indexBuildMs.toFixed(0)} ms`,
      "",
      renderRetrievalStudy(rows),
    ].join("\n"),
  );

  const outDir = join(repoRoot, "bench", "local");
  await mkdir(outDir, { recursive: true });
  const outPath = join(outDir, `retrieval-${study.anchor}-${args.budget}.json`);
  await writeFile(
    outPath,
    `${JSON.stringify(
      {
        anchor: study.anchor,
        wikiDigest: study.wikiDigest,
        budget: args.budget,
        indexBuildMs: study.indexBuildMs,
        rows,
        misses: Object.fromEntries(
          Object.entries(study.results).map(([strategy, results]) => [
            strategy,
            results
              .filter((r) => r.firstGoldRank === null || r.firstGoldRank > 10)
              .map((r) => ({ id: r.query.id, rank: r.firstGoldRank })),
          ]),
        ),
      },
      null,
      2,
    )}\n`,
  );
  console.log(`\njson       ${outPath}`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? `error: ${err.message}` : err);
    process.exit(1);
  },
);
