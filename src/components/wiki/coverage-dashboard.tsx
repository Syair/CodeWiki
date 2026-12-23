import { consolidateUrl, planUrl } from "@/lib/wiki/page/page-url";
import { pct } from "@/lib/format";
import { BRIDGE_STYLE, TIER_STYLE } from "./vocab";
import { Gauge, Map, RefreshCw, Sparkles, TriangleAlert } from "lucide-react";
import type {
  AreaCoverage,
  CoverageGap,
  CoverageReport,
  CoverageTier,
} from "@/lib/wiki/coverage/coverage";
import { Link } from "@/components/wiki/project-link";

/** Gap rows shown before the rest collapse behind a <details> fold. */
const GAPS_ABOVE_FOLD = 30;

function TierStat({
  tier,
  count,
  total,
  hint,
}: {
  tier: CoverageTier;
  count: number;
  total: number;
  hint: string;
}) {
  return (
    <div className="rounded-xl border border-border bg-card p-4" title={hint}>
      <div className="flex items-center gap-2">
        <span
          className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none ${TIER_STYLE[tier].chip}`}
        >
          {TIER_STYLE[tier].label}
        </span>
      </div>
      <p className="mt-2 text-2xl font-semibold tabular-nums">{count}</p>
      <p className="text-xs text-muted-foreground">{pct(count, total)} of files</p>
    </div>
  );
}

function AreaRow({ area }: { area: AreaCoverage }) {
  const share = area.total === 0 ? 0 : area.documented / area.total;
  return (
    <li className="flex items-center gap-3 py-1.5">
      <Link
        href={area.overview.url}
        className="w-56 shrink-0 truncate text-sm hover:underline"
        title={`Open the "${area.overview.title}" overview — deepen this Area from there`}
      >
        {area.overview.title}
      </Link>
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full bg-emerald-500"
          style={{ width: `${Math.round(share * 100)}%` }}
        />
      </div>
      <span className="w-36 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
        {area.documented} of {area.total} documented
      </span>
      {area.mapped > 0 ? (
        <Link
          href={planUrl({ kind: "area", slug: area.overview.slug })}
          className="w-24 shrink-0 text-right text-xs font-medium text-indigo-700 hover:underline dark:text-indigo-300"
          title={`Plan reviewed detail pages for this Area's ${area.mapped} undocumented file${area.mapped === 1 ? "" : "s"}`}
        >
          Plan {area.mapped} gap{area.mapped === 1 ? "" : "s"}
        </Link>
      ) : (
        <span className="w-24 shrink-0" />
      )}
    </li>
  );
}

function GapRow({ gap }: { gap: CoverageGap }) {
  return (
    <li className="flex items-center gap-3 py-1">
      <span
        className="w-8 shrink-0 text-right font-mono text-xs tabular-nums text-muted-foreground"
        title="Import-graph degree — how many files this one is wired to"
      >
        {gap.degree}
      </span>
      <span className="min-w-0 flex-1 truncate font-mono text-xs">{gap.path}</span>
      {gap.bridge && (
        <span
          className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none ${BRIDGE_STYLE.chip}`}
          title={BRIDGE_STYLE.title}
        >
          {BRIDGE_STYLE.label}
        </span>
      )}
      <span
        className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none ${TIER_STYLE[gap.tier].chip}`}
      >
        {TIER_STYLE[gap.tier].label}
      </span>
      {gap.area ? (
        <Link
          href={gap.area.url}
          className="w-40 shrink-0 truncate text-right text-xs text-muted-foreground hover:underline"
          title={`Claimed by "${gap.area.title}" — deepen that Area to document it`}
        >
          {gap.area.title}
        </Link>
      ) : (
        <span className="w-40 shrink-0 text-right text-xs text-muted-foreground/60">
          no area
        </span>
      )}
    </li>
  );
}

/**
 * The Coverage view: the human half of the one coverage
 * computation. Flat tier counts, per-Area rollups, and the degree-ranked Gap
 * list. Individual gap rows link to the claiming Area's overview (Round-2
 * deepening). The "Plan next coverage batch" action (COD-94) considers the whole
 * gap list, scouts a diverse set of workflow slices, and hands the merged
 * proposals to the Plan review surface — the server derives the scope from live
 * Coverage and the user reviews proposals before any generation runs.
 */
export function CoverageDashboard({ report }: { report: CoverageReport }) {
  const { totals, areas, gaps } = report;
  const aboveFold = gaps.slice(0, GAPS_ABOVE_FOLD);
  const belowFold = gaps.slice(GAPS_ABOVE_FOLD);

  return (
    // Same scroll-container reasoning as model-setup.tsx: the route's only
    // scrollable region needs a tab stop of its own so it can be scrolled from
    // the keyboard, whether or not the gap list below renders any links.
    <div
      role="region"
      aria-label="Coverage"
      tabIndex={0}
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="mx-auto max-w-4xl px-8 pb-24 pt-10">
        <div className="mb-2 flex items-center gap-2">
          <Gauge className="size-4 text-muted-foreground" />
          <span className="font-mono text-xs text-muted-foreground">
            wiki-wide coverage
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <h1 className="text-3xl font-semibold tracking-tight">Coverage</h1>
          <div className="flex items-center rounded-lg border border-border bg-muted/40 p-0.5 text-xs">
            <span className="rounded-md bg-background px-3 py-1.5 font-medium shadow-sm">
              List
            </span>
            <Link
              href="/wiki/coverage/map"
              className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-muted-foreground hover:text-foreground"
            >
              <Map className="size-3.5" />
              Map
            </Link>
          </div>
        </div>
        <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
          Every source file in the codebase, classified against the wiki:
          documented (a page chose to cite it), mapped (only an Area overview
          claims it), or unmapped (nothing cites it at all). Computed live
          against the current source — never stored.
        </p>

        {totals.files === 0 ? (
          <p className="mt-8 text-sm text-muted-foreground">
            No source files found — the target isn&apos;t a git repository, or
            nothing tracked has a supported language.
          </p>
        ) : (
          <>
            <div className="mt-6 grid grid-cols-3 gap-3">
              <TierStat
                tier="documented"
                count={totals.documented}
                total={totals.files}
                hint="Cited by at least one non-overview page — someone chose to write about it"
              />
              <TierStat
                tier="mapped"
                count={totals.mapped}
                total={totals.files}
                hint="Claimed by an Area overview but documented by nothing — map, not territory"
              />
              <TierStat
                tier="unmapped"
                count={totals.unmapped}
                total={totals.files}
                hint="No page cites it at all — likely newer than the last bootstrap"
              />
            </div>

            {totals.unmapped > 0 && (
              <div className="mt-4 flex items-start gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100">
                <TriangleAlert className="mt-0.5 size-4 shrink-0" />
                <p className="min-w-0 flex-1">
                  {totals.unmapped} file{totals.unmapped === 1 ? "" : "s"} are
                  claimed by no Area — they likely appeared after the last
                  bootstrap. A growing unmapped count means the Area partition
                  has drifted and re-clustering is due.
                </p>
                <Link
                  href={consolidateUrl("refresh-areas")}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-amber-400 bg-background px-2.5 py-1.5 text-xs font-medium text-foreground shadow-sm hover:bg-muted"
                >
                  <RefreshCw className="size-3.5" />
                  Refresh Areas
                </Link>
              </div>
            )}

            {areas.length > 0 && (
              <section className="mt-8">
                <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">
                  Areas
                </h2>
                <ul className="mt-3 divide-y divide-border rounded-xl border border-border bg-card px-4 py-1">
                  {areas.map((a) => (
                    <AreaRow key={a.overview.id} area={a} />
                  ))}
                </ul>
              </section>
            )}

            <section className="mt-8">
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">
                  Gap list
                </h2>
                {gaps.length > 0 && (
                  <Link
                    href={planUrl({ kind: "coverage" })}
                    className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-sm hover:bg-primary/90"
                    title="Plan the next batch of coverage pages — the whole gap list is considered, a diverse set of workflow slices is scouted, and you review the proposals before anything is generated"
                  >
                    <Sparkles className="size-3.5" />
                    Plan next coverage batch
                  </Link>
                )}
              </div>
              {gaps.length === 0 ? (
                <p className="mt-2 text-sm text-muted-foreground">
                  Every file is documented. Nothing to do here.
                </p>
              ) : (
                <>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {gaps.length} file{gaps.length === 1 ? "" : "s"} without an
                    authored page, most load-bearing first. Open a gap&apos;s
                    Area to deepen it.
                  </p>
                  <ul className="mt-3 divide-y divide-border rounded-xl border border-border bg-card px-4 py-1">
                    {aboveFold.map((g) => (
                      <GapRow key={g.path} gap={g} />
                    ))}
                  </ul>
                  {belowFold.length > 0 && (
                    <details className="mt-2">
                      <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                        Show {belowFold.length} more
                      </summary>
                      <ul className="mt-2 divide-y divide-border rounded-xl border border-border bg-card px-4 py-1">
                        {belowFold.map((g) => (
                          <GapRow key={g.path} gap={g} />
                        ))}
                      </ul>
                    </details>
                  )}
                </>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}
