/**
 * The **structural mutation** (merge, re-parent, Category pass, Refresh
 * Areas): load the corpus under the wiki write lock, decide the change on a
 * {@link StructuralPass}, and commit it as one Publication transaction.
 *
 * The pass owns the protocol every structural writer shares, so a writer
 * decides only *what* changes: which intent wins when one Page is touched
 * twice, the slug and code-owned identity of a Page it mints, how a dissolved
 * Page's inbound CrossLinks and children follow its successor, and the
 * judgement of every Page against the bytes it read (Monotone capture).
 *
 * The transaction keeps the structural path's load-bearing order: every
 * prior re-read before the first write, all writes *before* any delete, so a
 * crash mid-commit never leaves an inbound link pointing at a page already
 * gone (the map is a derived cache, but the pages must stay internally
 * consistent), and one Routing map rebuild, awaited: a structural
 * change lands only intents and removals whose rows await it, since a
 * structural op that silently returned success while leaving a stale map
 * would mislead the caller.
 *
 * No change drops a State chart with its Page: a dissolved Page's charts must
 * be held, under the same ids, by its successor as the change leaves it, or
 * the change is refused before anything is written ({@link chartsInTransit}).
 * A writer that dissolves a Page holding one carries the chart into its
 * successor first, as it was written; Publication lets the successor's write
 * add exactly that chart and nothing else.
 *
 * A dissolved Page's successor is recorded (page-successors.ts) before the
 * first write, for whoever still names its id: the Feature map's links are
 * not the change's to rewrite. A crash after it leaves an entry for a Page
 * still on disk, which says nothing until the Page is gone.
 *
 * The whole section runs under the wiki write lock, so the rebuilt
 * map is guaranteed to see this change's writes and deletes and no half of a
 * concurrent one.
 */

import type { GitPort } from "@/lib/git";
import { fileReferences } from "@/lib/wiki/page/file-references";
import { joinPage } from "@/lib/wiki/page/frontmatter";
import { newPageId } from "@/lib/wiki/page/id";
import { isValidPageId } from "@/lib/wiki/page/id-format";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import { validateForest } from "@/lib/wiki/page/navigation-forest";
import { rewriteCrossLinkId, unwrapCrossLinkId } from "@/lib/wiki/store/crosslinks";
import { pagePath } from "@/lib/wiki/store/layout";
import { recordDissolvedPages, type DissolvedPage } from "@/lib/wiki/store/page-successors";
import { listSlugs } from "@/lib/wiki/store/read";
import { forestNodes, type RoutingMap } from "@/lib/wiki/store/routing-map";
import {
  docParent,
  loadPageDocs,
  pageCorpusFingerprint,
  setParent,
  type PageDoc,
} from "@/lib/wiki/store/wiki-pages";
import { withWikiWrite } from "@/lib/wiki/store/write-lock";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import { mintSlug } from "@/lib/wiki/store/write";
import type { CallerAuthority } from "./caller-authority";
import {
  openWikiTransaction,
  prepareStructural,
  STRUCTURAL_INTENT_STRENGTH,
  type PreparedPage,
  type StructuralIntent,
} from "./publication";
import { StructuralRefusal } from "./publication-errors";

/** Who a structural change acts for and where it writes: the same for every Page of it. */
type StructuralTarget = {
  /** Source root: the WikiTarget half Publication anchors against. */
  cwd: string;
  wikiDir: string;
  /**
   * Who the change acts for, named by the transport that took the
   * decision. Required: a structural write is judged like any other.
   */
  authority: CallerAuthority;
  git?: GitPort;
  /** One clock for the whole change: the ids it mints and the anchor it stamps. */
  now?: Date;
  /**
   * A corpus read before the lock, reused only while the wiki dir still has
   * the fingerprint captured around that read; otherwise the corpus is read
   * again under the lock. Mutable docs are request-local: never retain them.
   */
  snapshot?: { docs: PageDoc[]; corpusFingerprint?: string };
};

/** A Page a structural change mints: an Area or a Category. */
type StructuralCreate = {
  title: string;
  role: "area" | "category";
  purpose: string;
  /** An Area's jurisdiction, as whole-file References; a Category has none. */
  files?: readonly string[];
};

/**
 * What a structural body edits. Every Page it writes is judged once, under the
 * strongest intent it was written with, against the bytes the change read.
 */
export type StructuralPass = {
  /** The corpus as the change leaves it so far: read under the lock, plus creates, less deletes. */
  readonly docs: readonly PageDoc[];
  /**
   * Record that `doc` is written under `intent`. A Page touched twice is one
   * write under the stronger intent ({@link STRUCTURAL_INTENT_STRENGTH}); a
   * Page this change deletes is never written.
   */
  write(doc: PageDoc, intent: StructuralIntent): void;
  /** Delete a Page; it lands only after every write. */
  delete(doc: PageDoc): void;
  /**
   * Delete `doc` and let the corpus follow `successor`: every inbound
   * CrossLink is rewritten to it (or unwrapped to its text when there is
   * none), and every child is re-parented under it (or made a root). A
   * successor that was itself a child of `doc` inherits `doc`'s parent
   * instead, never itself.
   */
  dissolve(doc: PageDoc, successor: string | null): { rebound: number; reparented: number };
  /**
   * Mint a new Area or Category at root: a fresh id, a slug free of every
   * Page file on disk (parsed or not) and of every earlier create, and the
   * code-owned structural identity Publication stamps from its intent.
   */
  create(page: StructuralCreate): Promise<PageDoc>;
};

/**
 * The one structural write: load the corpus, decide the change on the pass,
 * commit — inside a single wiki write-lock boundary.
 *
 * The snapshot the pass edits is read (or re-validated) *after* the lock is
 * held, which is the whole point (COD-180): a mutation derived from a
 * pre-lock read is a stale-snapshot lost update. Here the corpus can only be
 * obtained from inside the lock and the commit can only happen on the way
 * out, so committing a mutation derived from a stale read is unrepresentable.
 *
 * One refusal refuses the change before anything is written
 * ({@link StructuralRefusal}): a merge, a re-cluster or a Category tier is a
 * single reviewed decision, and publishing the half of it that happened to pass
 * would leave the forest in a state nobody approved.
 *
 * The lock is re-entrant, so nesting one structural write inside another is
 * one critical section, not a deadlock. An empty change commits nothing and
 * returns a null map — a body that decided against every op should not
 * republish the Routing map.
 */
export async function withStructuralChange<T>(
  target: StructuralTarget,
  body: (pass: StructuralPass) => Promise<T>,
): Promise<{ result: T; map: RoutingMap | null }> {
  return withWikiWrite(target.wikiDir, async () => {
    const now = target.now ?? new Date();
    const corpus = await loadCorpus(target);
    const writes = new Map<PageDoc, StructuralIntent>();
    const deleted = new Set<string>();
    const dissolved: Omit<DissolvedPage, "dissolvedAt">[] = [];
    const dissolvedDocs: { doc: PageDoc; successor: string | null }[] = [];
    let taken: Promise<Set<string>> | undefined;
    const live = () => corpus.filter((doc) => !deleted.has(doc.slug));

    const pass: StructuralPass = {
      get docs() {
        return live();
      },
      write(doc, intent) {
        if (deleted.has(doc.slug)) return;
        const existing = writes.get(doc);
        if (existing && STRUCTURAL_INTENT_STRENGTH[existing.kind] >= STRUCTURAL_INTENT_STRENGTH[intent.kind]) {
          return;
        }
        writes.set(doc, intent);
      },
      delete(doc) {
        writes.delete(doc);
        deleted.add(doc.slug);
      },
      dissolve(doc, successor) {
        if (doc.id === null) throw new Error(`Cannot dissolve "${doc.slug}": it has no id.`);
        const id = doc.id;
        const inherited = docParent(doc);
        // Every rewrite is computed before the first edit, so the corpus is
        // never left half rebound.
        const effects = live()
          .filter((other) => other !== doc)
          .map((other) => {
            const changed = successor
              ? rewriteCrossLinkId(other.body, id, successor)
              : unwrapCrossLinkId(other.body, id);
            return {
              other,
              body: changed.body,
              count: "rewritten" in changed ? changed.rewritten : changed.removed,
              child: docParent(other) === id,
            };
          });
        let rebound = 0;
        let reparented = 0;
        for (const { other, body, count, child } of effects) {
          if (count > 0) {
            other.body = body;
            rebound += count;
            pass.write(other, { kind: "link-rebind" });
          }
          if (child) {
            const isSuccessor = other.id !== null && other.id === successor;
            setParent(other, isSuccessor ? inherited : successor);
            if (!isSuccessor) reparented++;
            pass.write(other, { kind: "structural-move" });
          }
        }
        pass.delete(doc);
        dissolvedDocs.push({ doc, successor });
        if (isValidPageId(id)) {
          dissolved.push({
            pageId: id,
            title: typeof doc.data.title === "string" ? doc.data.title : doc.slug,
            successor: successor !== null && isValidPageId(successor) ? successor : null,
          });
        }
        return { rebound, reparented };
      },
      async create(page) {
        // Every Page file on disk, not just the docs that parsed: `loadPageDocs`
        // skips a Page whose frontmatter fails the schema, and a create must
        // never take its slug (Publication refuses that at the write too).
        taken ??= listSlugs(target.wikiDir).then(
          (slugs) => new Set([...slugs, ...corpus.map((doc) => doc.slug)]),
        );
        const slugs = await taken;
        const slug = await mintSlug(page.title, (candidate) => slugs.has(candidate));
        slugs.add(slug);
        const id = newPageId(now.getTime());
        const doc: PageDoc = {
          id,
          slug,
          path: pagePath(target.wikiDir, slug),
          // Identity and the Freshness anchor are left off: Publication stamps
          // both from the intent, so this carries only what the plan decided.
          data: {
            title: page.title,
            type: "overview",
            purpose: page.purpose,
            references: fileReferences(page.files ?? []),
          },
          body: `${page.purpose.trim()}\n`,
          // Not on disk yet: a create, with no evidence of its own to protect.
          source: null,
        };
        corpus.push(doc);
        const identity = { id, purpose: page.purpose };
        writes.set(
          doc,
          page.role === "area"
            ? { kind: "area-jurisdiction", identity }
            : { kind: "category-create", identity },
        );
        return doc;
      },
    };

    const result = await body(pass);
    if (writes.size === 0 && deleted.size === 0) return { result, map: null };

    const charts = await chartsInTransit(target.wikiDir, dissolvedDocs, live());
    if (charts.dropped.length > 0) throw new StructuralRefusal({ code: "invalid", errors: charts.dropped });

    const prepared = await prepareStructural(
      [...writes]
        .filter(([doc]) => !deleted.has(doc.slug))
        .map(([doc, intent]) => ({
          slug: doc.slug,
          source: joinPage(doc.data, doc.body),
          intent,
          // The bytes read under this lock, never the edited doc: a rebuilt
          // References list drops every `located_at` Monotone capture must
          // judge, and a carry still names the Page it read.
          prior: doc.source,
          carriedStateCharts: doc.id === null ? undefined : charts.carried.get(doc.id),
        })),
      {
        cwd: target.cwd,
        wikiDir: target.wikiDir,
        authority: target.authority,
        git: target.git,
        now: () => now,
      },
    );
    if (!prepared.ok) throw new StructuralRefusal(prepared);
    if (!(await recordDissolvedPages(target.wikiDir, dissolved, now))) {
      console.warn(
        "[commit] page-successors.json cannot be read, so it was left as it is: " +
          `the successors of ${dissolved.length} dissolved Page(s) are not recorded.`,
      );
    }
    return { result, map: await commitChange(target.wikiDir, prepared.pages, [...deleted]) };
  });
}

/**
 * Where the State charts of the dissolved Pages go. `carried`: by successor
 * id, the charts its successor takes, as the dissolved Page held them.
 * `dropped`: why each other chart would be lost, because its successor, as
 * the change leaves it, holds no chart of that id, or there is no successor.
 * A chart is a person's reviewed work and the target of Feature links, so a
 * structural change never drops one on the way; the reason names the
 * Features that link it.
 */
async function chartsInTransit(
  wikiDir: string,
  dissolved: readonly { doc: PageDoc; successor: string | null }[],
  live: readonly PageDoc[],
): Promise<{ dropped: string[]; carried: Map<string, StateChartModel[]> }> {
  const sourceOf = (doc: PageDoc) => joinPage(doc.data, doc.body);
  const carried = new Map<string, StateChartModel[]>();
  const holding = dissolved.filter(({ doc }) => (doc.source ?? sourceOf(doc)).includes("StateChart"));
  if (holding.length === 0) return { dropped: [], carried };
  const { readPageStateCharts } = await import("@/lib/wiki/page/compile-core");
  const load = await loadFeatureMap(wikiDir);
  const linkedBy = (pageId: string | null, chartId: string): string[] =>
    load.status !== "ok" || pageId === null
      ? []
      : load.map.features
          .filter(
            (feature) =>
              feature.stateCharts.applicability === "applicable" &&
              feature.stateCharts.links.some(
                (link) => link.state === "linked" && link.ownerPageId === pageId && link.chartId === chartId,
              ),
          )
          .map((feature) => `"${feature.name}"`);

  const reasons: string[] = [];
  for (const { doc, successor } of holding) {
    const charts = await readPageStateCharts(doc.source ?? sourceOf(doc));
    if (!charts.ok || charts.charts.length === 0) continue;
    const heir = successor === null ? undefined : live.find((other) => other.id === successor);
    const kept = heir ? await readPageStateCharts(sourceOf(heir)) : null;
    const keptIds = new Set(kept?.ok ? kept.charts.map((chart) => chart.id) : []);
    for (const chart of charts.charts) {
      if (heir?.id && keptIds.has(chart.id)) {
        carried.set(heir.id, [...(carried.get(heir.id) ?? []), chart]);
        continue;
      }
      const title = typeof doc.data.title === "string" ? doc.data.title : doc.slug;
      const features = linkedBy(doc.id, chart.id);
      reasons.push(
        `"${title}" holds the State chart "${chart.id}" (${chart.task}), and ` +
          (heir ? `the Page it is folded into does not hold it after this change` : `nothing takes its place`) +
          (features.length > 0 ? `; the Feature${features.length > 1 ? "s" : ""} ${features.join(", ")} link${features.length > 1 ? "" : "s"} it` : "") +
          `. A structural change never drops a State chart: move the chart first.`,
      );
    }
  }
  return { dropped: reasons, carried };
}

/**
 * The corpus a change edits, read under its lock: the caller's snapshot while
 * the wiki dir still has its fingerprint, a fresh parse otherwise, so a
 * concurrent edit forces a re-read rather than letting stale docs overwrite it.
 */
async function loadCorpus(target: StructuralTarget): Promise<PageDoc[]> {
  const { snapshot } = target;
  if (snapshot?.corpusFingerprint) {
    if ((await pageCorpusFingerprint(target.wikiDir)) === snapshot.corpusFingerprint) {
      return [...snapshot.docs];
    }
  }
  return loadPageDocs(target.wikiDir);
}

/**
 * Commit the structural change. Private, and only reachable from inside
 * {@link withStructuralChange}'s lock: one transaction holding the change's
 * writes and removals, whose commit returns the rebuilt map.
 *
 * The rebuilt map is checked against the forest invariants and any
 * violation is **reported, not thrown**. Throwing here would refuse nothing —
 * the pages are already on disk by the time the map is rebuilt — and a
 * pre-existing violation (say a Category left empty by an older run) would then
 * block every subsequent structural op. Refusal belongs at the op that would
 * create the violation, which is where the cycle guards live
 * (`applyMerge`/`applyReparent`); this is the backstop that makes a corruption
 * that slipped through *visible* instead of silent.
 */
async function commitChange(
  wikiDir: string,
  pages: readonly PreparedPage[],
  removals: readonly string[],
): Promise<RoutingMap | null> {
  const transaction = openWikiTransaction(wikiDir, { context: "structural commit" });
  for (const page of pages) {
    if (page.slug === null) {
      throw new Error(
        "A structural write must name the slug it replaces; " +
          "claiming a fresh slug is the content write's job.",
      );
    }
    transaction.write(page);
  }
  for (const slug of removals) transaction.delete(slug);
  const { map } = await transaction.commit();
  if (map) reportForestViolations(map);
  return map;
}

/** Surface the invariant violations the freshly rebuilt map still carries. */
function reportForestViolations(map: RoutingMap): void {
  const violations = validateForest(forestNodes(map));
  if (violations.length === 0) return;
  console.warn(
    `[commit] structural write left ${violations.length} forest invariant violation(s):\n` +
      violations.map((v) => `  - [${v.rule}] ${v.detail}`).join("\n"),
  );
}
