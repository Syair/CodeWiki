import { listPagesWithFrontmatter } from "@/lib/wiki/read";
import { getTargetCwd } from "@/lib/wiki/target";
import { loadReviewQueue } from "@/lib/catchup/load";
import { WikiSidebar } from "@/components/wiki/sidebar";
import { CommandPalette } from "@/components/wiki/command-palette";

export default async function WikiLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const cwd = await getTargetCwd();
  const pages = await listPagesWithFrontmatter(cwd);
  // Proactive review-queue count (ADR-0021): server-rendered so it refreshes
  // with the rest of the sidebar on router.refresh() after a queue action.
  const reviewQueueCount = (await loadReviewQueue(cwd)).length;
  return (
    <div className="flex min-h-0 flex-1">
      <WikiSidebar pages={pages} reviewQueueCount={reviewQueueCount} />
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
      <CommandPalette />
    </div>
  );
}
