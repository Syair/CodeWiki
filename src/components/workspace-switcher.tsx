"use client";

import { useEffect, useRef, useState } from "react";
import { Check, ChevronsUpDown, FolderGit2, LayoutGrid } from "lucide-react";
import { parseWorkspacePath, workspaceUrl, WORKSPACES_URL } from "@/lib/wiki/workspace/workspace-url";
import { Link, useProjectScope } from "@/components/wiki/project-link";

export type WorkspaceChoice = { id: string; name: string };

/**
 * The header's one-click way into a **Workspace**: every Workspace on this
 * machine, each opening at its Feature map, the view of all its members at
 * once. It names the Workspace the tab shows, and none inside a project.
 * Making and managing Workspaces stays on the list it links to.
 */
export function WorkspaceSwitcher({ workspaces }: { workspaces: readonly WorkspaceChoice[] }) {
  const { wikiPath } = useProjectScope();
  const place = parseWorkspacePath(wikiPath);
  const currentId = place?.kind === "workspace" ? place.workspaceId : null;
  const current = workspaces.find((w) => w.id === currentId) ?? null;
  const [open, setOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // With none to choose from, the header goes straight to where one is made.
  if (workspaces.length === 0) {
    return (
      <Link
        href={WORKSPACES_URL}
        aria-label="Workspaces"
        title="Group registered projects and see their Feature maps together"
        className="flex h-8 items-center gap-2 rounded-md border border-border bg-background px-2 text-xs font-medium hover:bg-muted sm:px-2.5"
      >
        <FolderGit2 className="size-3.5 text-muted-foreground" />
        <span className="hidden md:inline">Workspaces</span>
      </Link>
    );
  }

  return (
    <div className="relative" ref={panelRef}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="true"
        aria-label={`Switch workspace. Current workspace: ${current?.name ?? "None"}`}
        className="flex h-8 items-center gap-2 rounded-md border border-border bg-background px-2 text-xs font-medium hover:bg-muted sm:px-2.5"
      >
        <FolderGit2 className="size-3.5 text-muted-foreground" />
        <span className="hidden max-w-[180px] truncate md:inline">{current?.name ?? "Workspaces"}</span>
        <ChevronsUpDown className="hidden size-3 text-muted-foreground sm:block" />
      </button>
      {open && (
        <div className="fixed inset-x-2 top-14 z-50 max-h-[calc(100dvh-4rem)] overflow-y-auto rounded-lg border border-border bg-popover p-2 shadow-xl sm:absolute sm:inset-x-auto sm:right-0 sm:top-9 sm:w-72">
          <p className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            Workspaces
          </p>
          <ul className="space-y-0.5">
            {workspaces.map((w) => (
              <li key={w.id}>
                <Link
                  href={workspaceUrl(w.id, "map")}
                  onClick={() => setOpen(false)}
                  aria-current={w.id === currentId ? "page" : undefined}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted/60"
                >
                  <span className="min-w-0 flex-1 truncate">{w.name}</span>
                  {w.id === currentId && <Check className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
                </Link>
              </li>
            ))}
          </ul>
          <div className="mt-1 border-t border-border pt-1">
            <Link
              href={WORKSPACES_URL}
              onClick={() => setOpen(false)}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-muted/60 hover:text-foreground"
            >
              <LayoutGrid className="size-3.5" />
              All workspaces…
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
