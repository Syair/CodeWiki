import { getTargetCwd, getWikiDir } from "@/lib/wiki/target";
import { loadCatchup } from "@/lib/catchup/load";
import { CatchupView } from "@/components/wiki/catchup-view";

export const dynamic = "force-dynamic";

export const metadata = { title: "Catch up" };

export default async function CatchupPage() {
  const cwd = await getTargetCwd();
  const report = await loadCatchup(cwd, await getWikiDir(cwd));
  return <CatchupView report={report} />;
}
