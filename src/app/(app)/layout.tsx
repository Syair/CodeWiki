import Link from "next/link";
import Image from "next/image";
import { loadRegistry } from "@/lib/projects/registry";
import { ProjectSwitcher } from "@/components/project-switcher";
import { ThemeToggle } from "@/components/theme-toggle";
import { HeaderActions } from "@/components/wiki/header-actions";
import { GlobalAgentControl } from "@/components/wiki/agent-model-control";

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const registry = await loadRegistry();

  return (
    <div className="flex h-screen flex-col">
      <header className="z-30 flex shrink-0 items-center gap-2 border-b border-border bg-background/95 px-3 py-2.5 backdrop-blur sm:gap-3 sm:px-5">
        <Link
          href="/"
          className="flex shrink-0 items-center gap-2 text-sm font-semibold"
        >
          <Image
            src="/logo.svg"
            alt=""
            width={24}
            height={24}
            className="size-6"
            priority
          />
          <span className="hidden sm:inline">CodeWiki</span>
        </Link>
        <HeaderActions />
        <GlobalAgentControl />
        <ThemeToggle />
        <ProjectSwitcher initial={registry} />
      </header>
      <main className="flex min-h-0 flex-1">{children}</main>
    </div>
  );
}
