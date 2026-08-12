import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { loadCatchup } from "@/lib/catchup/load";
import { CatchupView } from "@/components/wiki/catchup-view";

export const dynamic = "force-dynamic";

export const metadata = { title: "Catch up" };

export default async function CatchupPage() {
  const target = await resolveAppWikiTarget();
  const report = await loadCatchup(target.cwd, target.wikiDir, target.project);
  return <CatchupView report={report} />;
}
