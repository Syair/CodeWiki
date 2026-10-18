"use client";

import { useEffect, useId, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  ChevronsUpDown,
  Check,
  FolderPlus,
  Folder,
  FolderInput,
  Trash2,
} from "lucide-react";
import type { Project, Registry } from "@/lib/projects/registry";
import { fetchJson, getJson, postJson } from "@/lib/http/action-result";
import { useDialogPanel } from "@/components/wiki/modal-shell";
import { WIKI_DIR } from "@/lib/wiki/page/page-location";

/**
 * The GET /api/projects response enriches each project (ADR-0023) with its
 * resolved wiki dir and whether that dir has content (drives the Migrate
 * button's enabled state). The `initial` prop is the bare registry; enriched
 * fields populate on the first refresh.
 */
type EnrichedProject = Project & {
  effectiveWikiDir?: string;
  wikiHasContent?: boolean;
};
type EnrichedRegistry = {
  projects: EnrichedProject[];
  currentPath: string | null;
};

type Props = {
  initial: Registry;
};

export function ProjectSwitcher({ initial }: Props) {
  const router = useRouter();
  const [registry, setRegistry] = useState<EnrichedRegistry>(initial);
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newPath, setNewPath] = useState("");
  const [newOutput, setNewOutput] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Which project's output editor is expanded, and its draft path.
  const [managingPath, setManagingPath] = useState<string | null>(null);
  const [outputDraft, setOutputDraft] = useState("");
  const [outputError, setOutputError] = useState<string | null>(null);
  // Removing a project is destructive and irreversible from here, so it is
  // confirmed in the app's own dialog rather than a `window.confirm` the page
  // cannot style, label, or make screen-reader-correct.
  const [pendingRemoval, setPendingRemoval] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const panelRef = useRef<HTMLDivElement>(null);
  // Ids for the label/description/error wiring below. `useId` rather than fixed
  // strings because this switcher renders once per layout but the output editor
  // renders per project row.
  const fieldId = useId();
  const newPathId = `${fieldId}-path`;
  const newOutputId = `${fieldId}-output`;
  const addErrorId = `${fieldId}-add-error`;
  const outputId = `${fieldId}-managed-output`;
  const outputHelpId = `${fieldId}-managed-output-help`;
  const outputErrorId = `${fieldId}-managed-output-error`;

  const current =
    registry.projects.find((p) => p.path === registry.currentPath) ??
    registry.projects[0] ??
    null;

  const refresh = async () => {
    const result = await getJson<EnrichedRegistry>("/api/projects");
    if (result.ok) setRegistry(result.data);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        setOpen(false);
        setAdding(false);
        setManagingPath(null);
        setError(null);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  // Toggle the panel; on open, pull the enriched registry
  // (effectiveWikiDir / wikiHasContent) so Migrate's enabled state is current.
  const toggleOpen = () => {
    const next = !open;
    setOpen(next);
    if (next) void refresh();
  };

  const switchTo = async (path: string) => {
    setError(null);
    const result = await postJson("/api/projects/current", { path });
    if (!result.ok) {
      setError(result.error);
      return;
    }
    await refresh();
    setOpen(false);
    // Land on / — it resolves to the *new* project's overview/first page.
    // Staying on the current URL would 404: the old project's slug almost
    // never exists in the new project's wiki.
    startTransition(() => {
      router.push("/");
      router.refresh();
    });
  };

  const addAndSwitch = async () => {
    setError(null);
    const path = newPath.trim();
    if (!path) {
      setError("Path required");
      return;
    }
    const result = await postJson<Project>("/api/projects", {
      path,
      outputPath: newOutput.trim() || undefined,
    });
    if (!result.ok) {
      setError(result.error);
      return;
    }
    const project = result.data;
    setNewPath("");
    setNewOutput("");
    setAdding(false);
    await switchTo(project.path);
  };

  const remove = async (path: string) => {
    setError(null);
    setPendingRemoval(null);
    const wasCurrent = path === registry.currentPath;
    const result = await fetchJson("/api/projects", {
      method: "DELETE",
      body: { path },
    });
    if (!result.ok) {
      setError(result.error);
      return;
    }
    await refresh();
    startTransition(() => {
      // Removing the current project silently switches to another one —
      // same stale-slug problem as switchTo, so re-land on /.
      if (wasCurrent) router.push("/");
      router.refresh();
    });
  };

  const openOutputEditor = (p: EnrichedProject) => {
    setManagingPath(p.path);
    setOutputDraft(p.outputPath ?? "");
    setOutputError(null);
  };

  // op:"edit" repoints the registry only; op:"migrate" moves the wiki first.
  const saveOutput = async (path: string, op: "edit" | "migrate") => {
    setOutputError(null);
    const result = await fetchJson("/api/projects", {
      method: "PATCH",
      body: { path, op, outputPath: outputDraft.trim() || null },
    });
    if (!result.ok) {
      setOutputError(result.error);
      return;
    }
    setManagingPath(null);
    await refresh();
    startTransition(() => router.refresh());
  };

  return (
    <div className="relative" ref={panelRef}>
      <button
        onClick={toggleOpen}
        aria-label={`Switch project. Current project: ${current?.name ?? "No project"}`}
        className="flex h-8 items-center gap-2 rounded-md border border-border bg-background px-2 text-xs font-medium hover:bg-muted disabled:opacity-50 sm:px-2.5"
        disabled={isPending}
      >
        <Folder className="size-3.5 text-muted-foreground" />
        <span className="hidden max-w-[180px] truncate md:inline">
          {current?.name ?? "No project"}
        </span>
        <ChevronsUpDown className="hidden size-3 text-muted-foreground sm:block" />
      </button>

      {open && (
        <div className="fixed inset-x-2 top-14 z-50 rounded-lg border border-border bg-popover shadow-xl sm:absolute sm:inset-x-auto sm:right-0 sm:top-9 sm:w-80">
          <div className="border-b border-border p-2">
            <p className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              Projects
            </p>
            <ul className="space-y-0.5">
              {registry.projects.map((p) => {
                const isCurrent = p.path === registry.currentPath;
                const isManaging = managingPath === p.path;
                return (
                  <li
                    key={p.path}
                    className="group rounded-md focus-within:bg-muted/30"
                  >
                    <div className="flex items-center gap-1">
                      <button
                        onClick={() => switchTo(p.path)}
                        className={`flex flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-muted/60 ${
                          isCurrent ? "bg-muted/40" : ""
                        }`}
                      >
                        <span className="flex size-3.5 items-center justify-center">
                          {isCurrent ? (
                            <Check className="size-3.5 text-primary" />
                          ) : null}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-xs font-medium">
                            {p.name}
                          </span>
                          <span className="block truncate font-mono text-[10px] text-muted-foreground">
                            {p.path}
                          </span>
                          {p.outputPath && (
                            <span className="block truncate font-mono text-[10px] text-primary/70">
                              → {p.outputPath}
                            </span>
                          )}
                        </span>
                      </button>
                      <button
                        onClick={() =>
                          isManaging ? setManagingPath(null) : openOutputEditor(p)
                        }
                        title="Wiki output location"
                        className="rounded p-1 opacity-0 transition-opacity hover:bg-muted focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
                        aria-label={`Edit wiki output location for ${p.name}`}
                      >
                        <FolderInput className="size-3 text-muted-foreground" />
                      </button>
                      <button
                        onClick={() => setPendingRemoval(p.path)}
                        title={`Remove ${p.name} from the project list`}
                        className="rounded p-1 opacity-0 transition-opacity hover:bg-destructive/10 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
                        aria-label={`Remove ${p.name}`}
                      >
                        <Trash2 className="size-3 text-destructive" />
                      </button>
                    </div>

                    {isManaging && (
                      <div className="space-y-2 px-2 pb-2 pt-1">
                        <p
                          id={outputHelpId}
                          className="text-[10px] text-muted-foreground"
                        >
                          Where this wiki is written. Blank = in-repo{" "}
                          <code className="font-mono">{WIKI_DIR}/</code>. Edit
                          repoints only; Migrate moves the existing wiki.
                        </p>
                        <label htmlFor={outputId} className="sr-only">
                          Wiki output location for {p.name}
                        </label>
                        <input
                          autoFocus
                          id={outputId}
                          name="outputPath"
                          value={outputDraft}
                          onChange={(e) => setOutputDraft(e.target.value)}
                          placeholder="/absolute/path/to/wiki (blank = in-repo)"
                          // A filesystem path: no saved-value list applies, and
                          // autocorrect on a path is actively wrong.
                          autoComplete="off"
                          spellCheck={false}
                          autoCapitalize="none"
                          aria-invalid={outputError !== null}
                          aria-describedby={
                            outputError
                              ? `${outputErrorId} ${outputHelpId}`
                              : outputHelpId
                          }
                          className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs outline-none focus:ring-2 focus:ring-ring/40"
                        />
                        {/* Announced when it appears, and bound to the field it
                            is about: the guards here reject a path for reasons
                            the user has to read (relative, collides with another
                            project, destination not empty). */}
                        <p
                          id={outputErrorId}
                          role="alert"
                          className="text-[11px] text-destructive empty:hidden"
                        >
                          {outputError}
                        </p>
                        <div className="flex flex-wrap gap-2">
                          <button
                            onClick={() => saveOutput(p.path, "edit")}
                            className="rounded-md border border-border px-2 py-1 text-xs hover:bg-muted"
                            title="Update the registry only — does not move files"
                          >
                            Save (no move)
                          </button>
                          <button
                            onClick={() => saveOutput(p.path, "migrate")}
                            disabled={!p.wikiHasContent}
                            className="rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-40"
                            title={
                              p.wikiHasContent
                                ? "Move the existing wiki to this location"
                                : "Nothing to migrate — the wiki directory is empty"
                            }
                          >
                            Migrate now
                          </button>
                          <button
                            onClick={() => {
                              setManagingPath(null);
                              setOutputError(null);
                            }}
                            className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
              {registry.projects.length === 0 && (
                <li className="px-2 py-1.5 text-xs text-muted-foreground">
                  No projects yet.
                </li>
              )}
            </ul>
          </div>

          <div className="p-2">
            {adding ? (
              <div className="space-y-2">
                {/* Both fields take an absolute path and neither is obvious from
                    its own value, so the placeholder cannot be the label: it is
                    gone the moment you type, and the second field then looks
                    like a duplicate of the first. */}
                <div className="space-y-1">
                  <label
                    htmlFor={newPathId}
                    className="block text-[10px] font-semibold uppercase tracking-wider text-muted-foreground"
                  >
                    Codebase path
                  </label>
                  <input
                    autoFocus
                    id={newPathId}
                    name="projectPath"
                    value={newPath}
                    onChange={(e) => setNewPath(e.target.value)}
                    placeholder="/absolute/path/to/codebase"
                    autoComplete="off"
                    spellCheck={false}
                    autoCapitalize="none"
                    aria-invalid={error !== null}
                    aria-describedby={error ? addErrorId : undefined}
                    className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs outline-none focus:ring-2 focus:ring-ring/40"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") addAndSwitch();
                      if (e.key === "Escape") {
                        setAdding(false);
                        setNewPath("");
                        setNewOutput("");
                        setError(null);
                      }
                    }}
                  />
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor={newOutputId}
                    className="block text-[10px] font-semibold uppercase tracking-wider text-muted-foreground"
                  >
                    Wiki output location{" "}
                    <span className="font-normal normal-case tracking-normal">
                      (optional)
                    </span>
                  </label>
                  <input
                    id={newOutputId}
                    name="outputPath"
                    value={newOutput}
                    onChange={(e) => setNewOutput(e.target.value)}
                    placeholder={`blank = in-repo ${WIKI_DIR}/`}
                    autoComplete="off"
                    spellCheck={false}
                    autoCapitalize="none"
                    aria-describedby={error ? addErrorId : undefined}
                    className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs outline-none focus:ring-2 focus:ring-ring/40"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") addAndSwitch();
                      if (e.key === "Escape") {
                        setAdding(false);
                        setNewPath("");
                        setNewOutput("");
                        setError(null);
                      }
                    }}
                  />
                </div>
                {/* `role="alert"` on an element that is always present, so the
                    message is announced when it arrives — a node that appears
                    with the role already on it is missed by some screen readers. */}
                <p
                  id={addErrorId}
                  role="alert"
                  className="text-[11px] text-destructive empty:hidden"
                >
                  {error}
                </p>
                <div className="flex gap-2">
                  <button
                    onClick={addAndSwitch}
                    className="rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90"
                  >
                    Add &amp; switch
                  </button>
                  <button
                    onClick={() => {
                      setAdding(false);
                      setNewPath("");
                      setNewOutput("");
                      setError(null);
                    }}
                    className="rounded-md px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <button
                onClick={() => setAdding(true)}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-muted/60 hover:text-foreground"
              >
                <FolderPlus className="size-3.5" />
                Add project…
              </button>
            )}
          </div>
        </div>
      )}

      {pendingRemoval !== null && (
        <RemoveProjectDialog
          path={pendingRemoval}
          onCancel={() => setPendingRemoval(null)}
          onConfirm={() => void remove(pendingRemoval)}
        />
      )}
    </div>
  );
}

/**
 * The confirmation `window.confirm` used to give: same question, but as a real
 * dialog — focus moves into it, Escape and Cancel both dismiss, Tab stays
 * inside, and focus returns to the trash button that opened it.
 */
function RemoveProjectDialog({
  path,
  onCancel,
  onConfirm,
}: {
  path: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const titleId = useId();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const { panelRef, dialogProps } = useDialogPanel({
    onClose: onCancel,
    initialFocus: confirmRef,
  });

  return (
    <>
      <div className="fixed inset-0 z-[60] bg-black/50" onClick={onCancel} />
      <div className="fixed inset-0 z-[70] flex items-center justify-center p-6">
        <div
          ref={panelRef}
          {...dialogProps}
          aria-labelledby={titleId}
          className="w-full max-w-sm rounded-xl border border-border bg-background p-5 shadow-2xl outline-none"
        >
          <h2 id={titleId} className="text-sm font-semibold">
            Remove {path} from the project list?
          </h2>
          <p className="mt-2 text-xs text-muted-foreground">
            The registry entry is removed. Nothing on disk is deleted — the
            codebase and its wiki directory stay where they are.
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground"
            >
              Cancel
            </button>
            <button
              type="button"
              ref={confirmRef}
              onClick={onConfirm}
              className="rounded-md bg-destructive/10 px-3 py-1.5 text-xs font-medium text-destructive hover:bg-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30"
            >
              Remove
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
