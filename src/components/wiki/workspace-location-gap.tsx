import { TriangleAlert } from "lucide-react";
import type { LocationGap } from "@/lib/projects/workspace-location";

const HEADINGS: Record<LocationGap["kind"], string> = {
  "folder-missing": "Save location is gone",
  "file-missing": "Save location holds no workspace.json",
  unreadable: "Save location cannot be read",
  corrupt: "Save location holds a workspace.json that cannot be used",
};

/**
 * A **Workspace** whose save location cannot be read, as a named gap: what is
 * wrong, at which path, and that nothing was written there. Its members are
 * unknown until the folder is readable again, so nothing else of it is drawn.
 */
export function WorkspaceLocationGap({ gap }: { gap: LocationGap }) {
  return (
    <section
      data-location-gap={gap.kind}
      aria-labelledby="workspace-location-gap-title"
      className="mt-8 rounded-lg border border-amber-300 bg-amber-50 p-4 text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-50"
    >
      <h2 id="workspace-location-gap-title" className="flex items-center gap-2 text-base font-semibold">
        <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
        {HEADINGS[gap.kind]}
      </h2>
      <p className="mt-2 text-sm">{gap.message}</p>
      <p className="mt-2 break-all font-mono text-xs">{gap.location}</p>
      <p className="mt-3 text-xs">
        Nothing in that folder was changed. Restore it to read this workspace again, or delete the workspace from
        this list, which leaves the folder as it is.
      </p>
    </section>
  );
}
