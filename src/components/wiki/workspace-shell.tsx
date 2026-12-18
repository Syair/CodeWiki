"use client";

import { useEffect } from "react";
import { useSearchParams, useSelectedLayoutSegment } from "next/navigation";
import {
  ArrowLeft,
  FolderGit2,
  LayoutDashboard,
  LoaderCircle,
  Map as MapIcon,
  MessageCircleQuestion,
  Radar,
  Search,
  Settings,
  TriangleAlert,
} from "lucide-react";
import type { WorkspaceAskMemberOption } from "@/lib/wiki/ask/workspace-contract";
import {
  carriesMapSelection, readWorkspaceMapPlace, rememberWorkspaceCookie, SECTION_SEGMENTS, workspaceUrl, WORKSPACES_URL,
  type WorkspaceSection,
} from "@/lib/wiki/workspace/workspace-url";
import { WorkspacePlace } from "./workspace-place";
import { Link, useLinkStatus } from "@/components/wiki/project-link";
import { WorkspaceAskOverlay, WorkspaceAskProvider } from "@/components/wiki/workspace-ask";

function PendingSection({ label }: { label: string }) {
  const { pending } = useLinkStatus();
  if (!pending) return null;
  return (
    <span role="status" className="ml-auto inline-flex items-center">
      <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
      <span className="sr-only">Opening {label}…</span>
    </span>
  );
}

const ITEMS: { section: WorkspaceSection; label: string; icon: typeof MapIcon }[] = [
  { section: "overview", label: "Overview", icon: LayoutDashboard },
  { section: "map", label: "Feature Map", icon: MapIcon },
  { section: "search", label: "Search", icon: Search },
  { section: "ask", label: "Ask", icon: MessageCircleQuestion },
  { section: "impact", label: "Impact", icon: Radar },
  { section: "projects", label: "Projects", icon: FolderGit2 },
  { section: "settings", label: "Settings", icon: Settings },
];

/**
 * The navigation around every screen of one **Workspace**. It is the
 * Workspace's own: no member's wiki tree and no project's actions, since a
 * Workspace is not inside any project. A sidebar beside the screen on a wide
 * viewport, a row of tabs above it on a narrow one.
 *
 * It also holds the Workspace's Ask (COD-305): the panel over every screen
 * and the full page share one conversation per scope through it.
 */
export function WorkspaceShell({
  workspace,
  askMembers,
  askAuthority = null,
  children,
}: {
  workspace: { id: string; name: string; gap: boolean };
  /** The members Ask offers; null while the save location cannot be read. */
  askMembers: readonly WorkspaceAskMemberOption[] | null;
  /** The Workspace's Ask authority read with those members; null when it could not be read. */
  askAuthority?: string | null;
  children: React.ReactNode;
}) {
  // The segment below this layout: null on the Overview.
  const segment = useSelectedLayoutSegment();
  const query = useSearchParams();
  const place = readWorkspaceMapPlace(carriesMapSelection(segment) ? new URLSearchParams(query.toString()) : {});
  // So `/` reopens this Workspace's Feature map next time.
  useEffect(() => {
    document.cookie = rememberWorkspaceCookie(workspace.id);
  }, [workspace.id]);
  return (
    <WorkspaceAskProvider
      workspace={{ id: workspace.id, name: workspace.name }}
      members={askMembers}
      authority={askAuthority}
      onAskPage={segment === SECTION_SEGMENTS.ask}
    >
      <div className="flex min-h-0 min-w-0 max-w-full flex-1 flex-col md:flex-row">
        <aside className="shrink-0 border-b border-border bg-muted/20 md:w-60 md:border-b-0 md:border-r">
          <div className="flex items-center gap-2 px-4 pt-3 md:block md:px-3 md:pt-4">
            <Link
              href={WORKSPACES_URL}
              className="inline-flex shrink-0 items-center gap-1 rounded text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ArrowLeft className="size-3.5" aria-hidden="true" />
              All workspaces
            </Link>
            <p className="flex min-w-0 items-center gap-1.5 truncate text-sm font-semibold md:mt-3 md:px-2">
              {workspace.gap && (
                <TriangleAlert
                  className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                  aria-label="Save location cannot be read"
                />
              )}
              <span className="truncate" title={workspace.name}>
                {workspace.name}
              </span>
            </p>
          </div>
          <nav aria-label="Workspace sections" className="px-2 pb-2 pt-2 md:px-3 md:pt-3">
            <ul className="flex gap-1 overflow-x-auto md:flex-col md:gap-0.5 md:overflow-visible">
              {ITEMS.map(({ section, label, icon: Icon }) => {
                const active = segment === SECTION_SEGMENTS[section];
                return (
                  <li key={section} className="shrink-0">
                    <Link
                      href={workspaceUrl(workspace.id, section, place)}
                      aria-label={label}
                      aria-current={active ? "page" : undefined}
                      className={`flex items-center gap-2 whitespace-nowrap rounded px-2.5 py-1.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:border-l-2 ${
                        active
                          ? "bg-primary/10 font-medium text-foreground md:border-primary"
                          : "text-muted-foreground hover:bg-primary/5 hover:text-foreground md:border-transparent"
                      }`}
                    >
                      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                      {label}
                      <PendingSection label={label} />
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
        </aside>
        <WorkspacePlace.Provider value={place}>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
        </WorkspacePlace.Provider>
        <WorkspaceAskOverlay />
      </div>
    </WorkspaceAskProvider>
  );
}

/**
 * What a Workspace URL shows when no Workspace on this machine has its id:
 * deleted, or made on another machine. Named, never replaced by another
 * Workspace, which would show the reader a group they did not ask for.
 */
export function WorkspaceMissing({ id }: { id: string }) {
  return (
    <div data-workspace-missing className="min-h-0 flex-1 overflow-y-auto">
      <section aria-labelledby="workspace-missing-title" className="mx-auto max-w-2xl px-4 pb-24 pt-16 sm:px-8">
        <h1 id="workspace-missing-title" className="flex items-center gap-2 text-xl font-semibold tracking-tight">
          <FolderGit2 className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
          This workspace is not on this machine
        </h1>
        <p className="mt-3 text-sm text-muted-foreground">
          Workspace id{" "}
          <code className="break-all rounded bg-muted px-1.5 py-0.5 font-mono text-[12px] text-foreground">{id}</code>
        </p>
        <p className="mt-4 text-sm leading-relaxed">
          No workspace with this id is registered here. It may have been deleted, or the link was made on another
          machine, whose workspaces this one does not share. Nothing else is opened in its place.
        </p>
        <p className="mt-6">
          <Link
            href={WORKSPACES_URL}
            className="inline-flex items-center gap-1.5 text-sm font-medium text-primary underline-offset-2 hover:underline"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            See every workspace on this machine
          </Link>
        </p>
      </section>
    </div>
  );
}
