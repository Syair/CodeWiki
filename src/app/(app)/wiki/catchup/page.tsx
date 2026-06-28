import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { loadCatchup } from "@/lib/catchup/load";
import { CatchupView } from "@/components/wiki/catchup-view";

export const dynamic = "force-dynamic";

export const metadata = { title: "Catch up" };

export default async function CatchupPage() {
  const { cwd, wikiDir } = await resolveAppWikiTarget();
  const report = await loadCatchup(cwd, wikiDir);
  return <CatchupView report={report} />;
}
