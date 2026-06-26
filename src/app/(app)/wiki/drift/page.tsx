import { exec as execCb } from "node:child_process";
import { promisify } from "node:util";
import { checkAllPagesDetailed } from "@/lib/drift";
import { checkPageGraph } from "@/lib/wiki/graph";
import { getTargetCwd, getWikiDir } from "@/lib/wiki/target";
import { DriftDashboard } from "@/components/wiki/drift-dashboard";

const exec = promisify(execCb);

export const dynamic = "force-dynamic";

export const metadata = { title: "Drift" };

async function getHeadSha(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await exec("git rev-parse --short HEAD", { cwd });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export default async function DriftPage() {
  const cwd = await getTargetCwd();
  const wikiDir = await getWikiDir(cwd);
  const [pages, graph, headSha] = await Promise.all([
    checkAllPagesDetailed(cwd, wikiDir),
    checkPageGraph(wikiDir),
    getHeadSha(cwd),
  ]);
  return <DriftDashboard pages={pages} graph={graph} headSha={headSha} />;
}
