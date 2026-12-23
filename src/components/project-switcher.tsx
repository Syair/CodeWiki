"use client";

import { useEffect, useId, useRef, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import {
  ChevronsUpDown,
  Check,
  FolderPlus,
  Folder,
  FolderGit2,
  FolderInput,
  Trash2,
  ArrowUpRight,
} from "lucide-react";
import type { Project, ProjectWikiState, Registry } from "@/lib/projects/registry";
import {
  addProject,
  createProjectId,
  readProjects,
  removeProject,
  setProjectOutput,
  switchProject,
} from "@/lib/projects/projects-client";
import {
  BACKDROP_ENTER,
  PANEL_ENTER,
  useDialogPanel,
} from "@/components/wiki/modal-shell";
import { WIKI_DIR } from "@/lib/wiki/store/page-location";
import { PROJECT_HOME_URL } from "@/lib/wiki/page/page-url";
import { forgetWorkspaceCookie, parseWorkspacePath, WORKSPACES_URL } from "@/lib/wiki/workspace/workspace-url";
import { inProject, parseProjectSegment } from "@/lib/wiki/placement/reader-url";
import { Link, useProjectScope, useRouter } from "@/components/wiki/project-link";
import { describeFailure } from "@/lib/http/action-result";
import { useHydrated } from "@/components/ui/use-hydrated";
import { ProjectBinding } from "./project-binding";

type Props = {
  /**
   * The registry with each project's Project id, which the first paint needs
   * to name the project the URL shows. The other enriched fields populate on
   * the first refresh.
   */
  initial: Registry & {
    projects: (Project & Pick<ProjectWikiState, "projectId"> & Partial<Pick<ProjectWikiState, "projectIdOpens">>)[];
  };
};

/**
 * The registry as the switcher holds it: bare as the server rendered it,
 * each project's wiki state filled in once `GET /api/projects` answers.
 */
type ShownRegistry = {
  projects: (Project & Partial<ProjectWikiState>)[];
  currentPath: string | null;
};

/** Choosing a project says the reader wants a project at `/` again, not the last Workspace. */
function forgetLastWorkspace(): void {
  document.cookie = forgetWorkspaceCookie();
}

/**
 * Leave for the default project with a full page load. A tab's client state
 * (the Planning feed, the Ask transcript, every module-level cache) belongs
 * to the project it was loaded for, and a full load is what resets all of it
 * at once.
 */
function openDefaultProject(): void {
  // `/` would otherwise reopen the last Workspace instead of the project.
  forgetLastWorkspace();
  window.location.assign("/");
}

export function ProjectSwitcher({ initial }: Props) {
  const router = useRouter();
  const scope = useProjectScope();
  const hydrated = useHydrated();
  const [registry, setRegistry] = useState<ShownRegistry>(initial);
  const [openedDefault] = useState(initial.currentPath);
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

  // The project this tab shows. A canonical URL names it, and the app's
  // default project (`currentPath`) says nothing about such a tab: another
  // tab may have changed the default since. Only a legacy URL, which names no
  // project, shows the default one. A shared id shows only the checkout
  // the user chose to serve it. The initial chooser handles an unbound id.
  const named =
    scope.projectId === null
      ? null
      : registry.projects.filter((p) => p.projectId === scope.projectId);
  const current =
    named === null
      ? (registry.projects.find((p) => p.path === openedDefault) ??
        registry.projects[0] ??
        null)
      : named.length === 1
        ? (named[0] ?? null)
        : named.find(project => project.projectIdOpens?.kind === "self") ?? null;
  // A Workspace route is inside no project (COD-301): it shows none, so a
  // change to the registry's default leaves it where it is, and a project's
  // own wiki is managed from that project's pages, never from here.
  const onWorkspace = parseWorkspacePath(scope.wikiPath) !== null;
  const shown = onWorkspace ? null : current;
  const linkId = shown?.projectId ? parseProjectSegment(shown.projectId) : null;
  const [idError, setIdError] = useState<string | null>(null);

  const refresh = async () => {
    const result = await readProjects();
    if (result.ok) setRegistry(result.data);
    return result;
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      // A dialog this panel opened is drawn outside it and still belongs to it.
      if (e.target instanceof Element && e.target.closest("[role=dialog]")) return;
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
  // (effectiveWikiDir / wikiMigratable) so Migrate's enabled state is current.
  const toggleOpen = () => {
    const next = !open;
    setOpen(next);
    if (next) void refresh();
  };

  const setDefault = async (path: string, openAfter = false) => {
    setError(null);
    const result = await switchProject(path);
    if (!result.ok) {
      setError(result.error);
      await refresh();
      return;
    }
    if (openAfter) openDefaultProject();
    else await refresh();
  };

  const openProject = async (path: string) => {
    setError(null);
    // Another tab may have changed a binding since this menu opened.
    const result = await refresh();
    if (!result.ok) return setError(result.error);
    const project = result.data.projects.find(p => p.path === path);
    if (!project) return setError("This project is no longer registered.");
    const id = project.projectId && parseProjectSegment(project.projectId);
    if (project.projectIdOpens?.kind === "elsewhere") {
      return setError(`Links open ${project.projectIdOpens.path}. Change the checkout for links first.`);
    }
    if (id) {
      forgetLastWorkspace();
      window.location.assign(inProject(id, PROJECT_HOME_URL));
    } else if (path === result.data.currentPath) {
      openDefaultProject();
    } else {
      // A legacy URL has no id and can only open the machine's default.
      await setDefault(path, true);
    }
  };

  const giveProjectId = async (path: string) => {
    setIdError(null);
    const result = await createProjectId(path);
    if (!result.ok) {
      setIdError(describeFailure(result, "Creating the Project id"));
      return;
    }
    await refresh();
    // The project this tab shows now has a canonical URL: go to it.
    if (path === shown?.path) openDefaultProject();
  };

  const addAndSwitch = async () => {
    setError(null);
    const path = newPath.trim();
    if (!path) {
      setError("Path required");
      return;
    }
    const result = await addProject({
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
    await openProject(project.path);
  };

  const remove = async (path: string) => {
    setError(null);
    setPendingRemoval(null);
    const wasShown = path === shown?.path;
    const result = await removeProject(path);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    // The project this tab shows is gone: open the default project instead.
    // Any other tab, a Workspace's included, stays and reads the registry anew.
    if (wasShown) {
      openDefaultProject();
      return;
    }
    await refresh();
    startTransition(() => router.refresh());
  };

  const openOutputEditor = (p: Project) => {
    setManagingPath(p.path);
    setOutputDraft(p.outputPath ?? "");
    setOutputError(null);
  };

  const saveOutput = async (path: string, op: "edit" | "migrate") => {
    setOutputError(null);
    const result = await setProjectOutput({
      path,
      op,
      outputPath: outputDraft.trim() || null,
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
        disabled={!hydrated || isPending}
      >
        <Folder className="size-3.5 text-muted-foreground" />
        <span className="hidden max-w-[180px] truncate md:inline">
          {current?.name ?? "No project"}
        </span>
        <ChevronsUpDown className="hidden size-3 text-muted-foreground sm:block" />
      </button>

      {open && (
        <div className="fixed inset-x-2 top-14 z-50 max-h-[calc(100dvh-4rem)] overflow-y-auto rounded-lg border border-border bg-popover shadow-xl sm:absolute sm:inset-x-auto sm:right-0 sm:top-9 sm:w-80">
          <div className="border-b border-border p-2">
            <p className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              Projects
            </p>
            {linkId && <ProjectBinding key={linkId} projectId={linkId} projects={registry.projects} />}
            {onWorkspace && (
              <p className="px-2 pb-1.5 text-[11px] text-muted-foreground" data-manage-elsewhere>
                A project&rsquo;s wiki location and Project id are managed from its own wiki: open it first.
              </p>
            )}
            <ul className="space-y-0.5">
              {registry.projects.map((p) => {
                const isCurrent = p.path === shown?.path;
                const isDefault = p.path === registry.currentPath;
                const isManaging = managingPath === p.path;
                // Offered only where a link to the id opens this very checkout: another
                // checkout may hold the same id and have been chosen to serve it.
                const ownWiki =
                  p.projectId && p.projectIdOpens?.kind === "self"
                    ? parseProjectSegment(p.projectId)
                    : null;
                const opensElsewhere = p.projectId ? p.projectIdOpens : null;
                const blocked = opensElsewhere?.kind === "elsewhere";
                const action = blocked ? "Shared link opens elsewhere" :
                  opensElsewhere?.kind === "ambiguous" ? "Choose checkout" :
                  p.projectId || isDefault ? "Open" : "Open and set default";
                return (
                  <li
                    key={p.path}
                    className="group rounded-md focus-within:bg-muted/30"
                  >
                    <div className="flex items-center gap-1">
                      <button
                        onClick={() => void openProject(p.path)}
                        disabled={blocked}
                        className={`flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-muted/60 disabled:cursor-not-allowed ${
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
                          <span className="block text-[10px] text-muted-foreground">
                            {action}{isDefault && " · Default"}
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
                      {onWorkspace ? (
                        ownWiki && (
                          // A full load: the reader's client state belongs to the project it opens.
                          <a
                            href={inProject(ownWiki, "/wiki/features")}
                            title={`Open ${p.name} to manage its wiki`}
                            className="rounded p-1 opacity-0 transition-opacity hover:bg-muted focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
                            aria-label={`Open ${p.name} to manage its wiki`}
                          >
                            <ArrowUpRight className="size-3 text-muted-foreground" />
                          </a>
                        )
                      ) : (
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
                      )}
                      <button
                        onClick={() => setPendingRemoval(p.path)}
                        title={`Remove ${p.name} from the project list`}
                        className="rounded p-1 opacity-0 transition-opacity hover:bg-destructive/10 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
                        aria-label={`Remove ${p.name}`}
                      >
                        <Trash2 className="size-3 text-destructive" />
                      </button>
                    </div>

                    {!isDefault && !blocked && opensElsewhere?.kind !== "ambiguous" && (ownWiki || onWorkspace || linkId) && (
                      <button
                        type="button"
                        aria-label={`Set ${p.name} as default`}
                        onClick={() => void setDefault(p.path)}
                        className="mb-1 ml-8 text-[11px] text-primary hover:underline"
                      >
                        Set as default
                      </button>
                    )}
                    {!onWorkspace && ownWiki && ownWiki !== linkId && (
                      <ProjectBinding projectId={ownWiki} projects={registry.projects} />
                    )}
                    {opensElsewhere?.kind === "elsewhere" && (
                      <p className="px-2 pb-1.5 pl-8 text-[10px] text-muted-foreground" data-id-opens-elsewhere>
                        Links to its Project id open{" "}
                        <span className="break-all font-mono">{opensElsewhere.path}</span>, the checkout chosen to serve
                        that id on this machine. {onWorkspace && "Open that project to manage its links. "}
                        Change the checkout for links to open this copy.
                      </p>
                    )}
                    {opensElsewhere?.kind === "ambiguous" && (
                      <p className="px-2 pb-1.5 pl-8 text-[10px] text-muted-foreground" data-id-opens-elsewhere>
                        Several checkouts here hold its Project id. Opening a link to that id asks which one serves it.
                      </p>
                    )}
                    {isManaging && !onWorkspace && (
                      <div className="space-y-2 px-2 pb-2 pt-1">
                        {p.projectId ? (
                          <p className="text-[10px] text-muted-foreground">
                            Project id{" "}
                            <code className="break-all font-mono text-foreground">
                              {p.projectId}
                            </code>
                          </p>
                        ) : p.projectId === null ? (
                          <div className="space-y-1">
                            <p className="text-[10px] text-muted-foreground">
                              This wiki has no Project id, so a link to it cannot name the
                              project and opens whichever project is the default. Creating
                              one writes it to the wiki&apos;s <code className="font-mono">policy.json</code>,
                              to commit with the wiki.
                            </p>
                            <button
                              onClick={() => void giveProjectId(p.path)}
                              className="rounded-md border border-border px-2 py-1 text-xs hover:bg-muted"
                            >
                              Create Project id
                            </button>
                            <p role="alert" className="text-[11px] text-destructive empty:hidden">
                              {idError}
                            </p>
                          </div>
                        ) : null}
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
                            disabled={!p.wikiMigratable}
                            className="rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-40"
                            title={
                              p.wikiMigratable
                                ? "Move the existing wiki to this location"
                                : "Nothing to migrate — the wiki directory holds no CodeWiki wiki"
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
              <>
                <button
                  onClick={() => setAdding(true)}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                >
                  <FolderPlus className="size-3.5" />
                  Add project…
                </button>
                {/* A Workspace groups registered projects, so it opens from
                    the project list rather than from one project's wiki
                    sidebar (COD-272), at a URL of its own that no project
                    prefix reaches (COD-301). */}
                <Link
                  href={WORKSPACES_URL}
                  onClick={() => setOpen(false)}
                  title="Group registered projects and search their wikis together"
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                >
                  <FolderGit2 className="size-3.5" />
                  Workspace
                </Link>
              </>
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
 * The removal confirmation as a real dialog rather than `window.confirm`:
 * focus moves into it, Escape and Cancel both dismiss, Tab stays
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

  // In the header, `fixed` would mean the header's box: see ModalShell.
  return createPortal(
    <>
      <div className={`fixed inset-0 z-[60] bg-black/50 ${BACKDROP_ENTER}`} onClick={onCancel} />
      <div className="fixed inset-0 z-[70] flex items-center justify-center p-6">
        <div
          ref={panelRef}
          {...dialogProps}
          aria-labelledby={titleId}
          className={`w-full max-w-sm rounded-xl border border-border bg-background p-5 shadow-2xl outline-none ${PANEL_ENTER}`}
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
    </>,
    document.body,
  );
}
