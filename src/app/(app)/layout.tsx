import Image from "next/image";
import { loadRegistry } from "@/lib/projects/registry";
import { listWorkspaces, workspaceLabel } from "@/lib/projects/workspaces";
import { projectIdOpenings, readProjectCheckouts } from "@/lib/wiki/workspace/project-checkouts";
import { ProjectSwitcher } from "@/components/project-switcher";
import { WorkspaceSwitcher } from "@/components/workspace-switcher";
import { ThemeToggle } from "@/components/theme-toggle";
import { HeaderActions } from "@/components/wiki/header-actions";
import { GlobalAgentControl } from "@/components/wiki/agent-model-control";
import { Link } from "@/components/wiki/project-link";
import { PROJECT_HOME_URL } from "@/lib/wiki/page/page-url";

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const [registry, checkouts, workspaceListings] = await Promise.all([
    loadRegistry(),
    readProjectCheckouts(),
    listWorkspaces(),
  ]);
  const workspaces = workspaceListings.map((entry) => ({ id: entry.id, name: workspaceLabel(entry) }));
  // The switcher names the project a canonical URL shows by its Project id,
  // so its first paint needs each project's id beside the registry.
  const idByPath = new Map(
    checkouts.map(({ project, reading }) => [
      project.path,
      reading.kind === "valid" ? reading.id : null,
    ]),
  );
  // And where a link to that id opens, so a Workspace's switcher offers a
  // project's own wiki only when its id leads to that very checkout.
  const openings = await projectIdOpenings(checkouts);
  const projects = registry.projects.map((project) => ({
    ...project,
    projectId: idByPath.get(project.path) ?? null,
    projectIdOpens: openings.get(project.path) ?? null,
  }));

  return (
    <div className="flex h-screen flex-col">
      {/* The header and the wiki sidebar repeat on every route, and the sidebar
          is a long page forest — without this a keyboard or screen-reader user
          Tabs through all of it to reach the content on each navigation. Hidden
          until focused, which is the only time it is useful. */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:border focus:border-border focus:bg-background focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:ring-2 focus:ring-ring"
      >
        Skip to main content
      </a>
      {/* Named for a View Transition (globals.css), so a card moving on the Feature map passes under it. */}
      <header className="z-30 flex shrink-0 items-center gap-2 border-b border-border bg-background/95 px-3 py-2.5 backdrop-blur [view-transition-name:app-header] sm:gap-3 sm:px-5">
        {/* Named for a narrow viewport too, where the word beside the logo is hidden. */}
        <Link
          href={PROJECT_HOME_URL}
          aria-label="CodeWiki"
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
        <WorkspaceSwitcher workspaces={workspaces} />
        <ProjectSwitcher initial={{ ...registry, projects }} />
      </header>
      {/* tabIndex so the skip link actually moves focus here, not just the
          viewport — a container with no tabindex is not a focus target. */}
      <main id="main-content" tabIndex={-1} className="flex min-h-0 flex-1 outline-none">
        {children}
      </main>
    </div>
  );
}
