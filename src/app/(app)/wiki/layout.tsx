import { listPagesWithFrontmatter } from "@/lib/wiki/read";
import { getTargetCwd } from "@/lib/wiki/target";
import { WikiSidebar } from "@/components/wiki/sidebar";
import { CommandPalette } from "@/components/wiki/command-palette";

export default async function WikiLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const cwd = await getTargetCwd();
  const pages = await listPagesWithFrontmatter(cwd);
  return (
    <div className="flex min-h-0 flex-1">
      <WikiSidebar pages={pages} />
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
      <CommandPalette />
    </div>
  );
}
