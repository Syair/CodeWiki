"use client";

import { useState, useTransition } from "react";
import { ChevronRight, FolderGit2, Plus, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { describeFailure } from "@/lib/http/action-result";
import type { LocationGap } from "@/lib/projects/workspace-location";
import { createWorkspace } from "@/lib/wiki/workspace/workspace-client";
import { workspaceUrl } from "@/lib/wiki/workspace/workspace-url";
import { Link, useRouter } from "@/components/wiki/project-link";
import { WorkspaceEditor } from "@/components/wiki/workspace-editor";

/** One Workspace as the list names it: by name, or by the gap its save location is. */
export type WorkspaceListItem = { id: string; name: string; members: number | null; gap: LocationGap["kind"] | null };

const GAP_WORDS: Record<LocationGap["kind"], string> = {
  "folder-missing": "Save location is gone",
  "file-missing": "Save location holds no workspace.json",
  unreadable: "Save location cannot be read",
  corrupt: "Save location cannot be used",
};

/**
 * Every **Workspace** on this machine, each opening at its own URL, and the
 * form that makes a new one. Nothing is opened for the reader: a Workspace is
 * always one the reader picked.
 */
export function WorkspaceList({
  workspaces,
  projects,
}: {
  workspaces: WorkspaceListItem[];
  /** Every registered project, for the member picker. */
  projects: { path: string; name: string }[];
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async (draft: { name: string; picked: string[]; location: string }) => {
    setError(null);
    const result = await createWorkspace({ name: draft.name, members: draft.picked, location: draft.location });
    if (!result.ok) {
      setError(describeFailure(result, "Could not save the workspace"));
      return;
    }
    setCreating(false);
    startTransition(() => router.push(workspaceUrl(result.data.id)));
  };

  return (
    <div
      role="region"
      aria-label="Workspaces"
      tabIndex={0}
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="mx-auto w-full max-w-4xl px-4 pb-24 pt-8 sm:px-8 sm:pt-10">
        <div className="mb-2 flex items-center gap-2">
          <FolderGit2 className="size-4 text-muted-foreground" aria-hidden="true" />
          <span className="font-mono text-xs text-muted-foreground">this machine only</span>
        </div>
        <h1 className="text-3xl font-semibold tracking-tight">Workspaces</h1>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">
          Group projects you have registered, see how they relate and search their wikis together. Each project keeps
          its own wiki, trunk and freshness; a workspace keeps its group in a folder you pick.
        </p>

        {!creating && (
          <div className="mt-6">
            <Button
              size="sm"
              onClick={() => {
                setError(null);
                setCreating(true);
              }}
            >
              <Plus className="size-3.5" aria-hidden="true" />
              New workspace
            </Button>
          </div>
        )}
        {creating && (
          <WorkspaceEditor
            mode="create"
            initial={{ name: "", picked: [], location: "" }}
            projects={projects}
            error={error}
            onSubmit={(draft) => void create(draft)}
            onCancel={() => setCreating(false)}
          />
        )}

        {workspaces.length === 0 ? (
          !creating && (
            <p className="mt-8 rounded-lg border border-dashed border-border p-6 text-sm text-muted-foreground">
              No workspace yet. Create one to search several projects&rsquo; wikis with one query.
            </p>
          )
        ) : (
          <ul aria-label="Workspaces on this machine" className="mt-8 space-y-2">
            {workspaces.map((workspace) => (
              <li key={workspace.id}>
                <Link
                  href={workspaceUrl(workspace.id)}
                  className="flex items-center gap-3 rounded-lg border border-border bg-card p-4 shadow-xs transition-colors motion-reduce:transition-none hover:border-primary/40 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-semibold [overflow-wrap:anywhere]">{workspace.name}</span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                      {workspace.gap ? (
                        <>
                          <TriangleAlert className="size-3 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                          {GAP_WORDS[workspace.gap]}
                        </>
                      ) : (
                        `${workspace.members} project${workspace.members === 1 ? "" : "s"}`
                      )}
                    </span>
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
