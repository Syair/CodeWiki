import { PlanShell } from "@/components/wiki/plan/PlanShell";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { listPagesWithFrontmatter } from "@/lib/wiki/wiki-pages";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Plan pages",
};

type PlanPageProps = {
  searchParams: Promise<{
    scope?: string | string[];
    slug?: string | string[];
  }>;
};

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function PlanPage({ searchParams }: PlanPageProps) {
  const params = await searchParams;
  const scope = first(params.scope);
  const slug = first(params.slug);
  const initialScopedLaunch =
    scope === "coverage"
      ? ({ scope: "coverage" } as const)
      : scope === "area" && slug
        ? ({ scope: "area", slug } as const)
        : scope === "discovery"
          ? ({ scope: "discovery" } as const)
          : null;

  const { wikiDir } = await resolveAppWikiTarget();
  const pageCount = (await listPagesWithFrontmatter(wikiDir)).length;
  return (
    <PlanShell
      initialScopedLaunch={initialScopedLaunch}
      initialWikiDescriptor={{ pageCount }}
    />
  );
}
