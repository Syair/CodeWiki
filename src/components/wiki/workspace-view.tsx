"use client";

import { useId, useRef, useState, useTransition } from "react";
import { FolderGit2, FolderInput, GitBranch, Pencil, Plus, Search, Trash2, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { describeFailure } from "@/lib/http/action-result";
import { pageUrl, slugPageUrl, withSearchParams } from "@/lib/wiki/page/page-url";
import type { LocationGap } from "@/lib/projects/workspace-location";
import { inProject } from "@/lib/wiki/placement/reader-url";
import type { WorkspaceMemberStatus } from "@/lib/wiki/workspace/members";
import { workspaceMapWikiUrl } from "@/lib/wiki/workspace/map-url";
import type { SystemDiagram } from "@/lib/wiki/workspace/system-diagram";
import {
  createWorkspace,
  deleteWorkspace,
  moveWorkspace,
  searchWorkspace,
  updateWorkspace,
} from "@/lib/wiki/workspace/workspace-client";
import type {
  MemberSearchResult,
  WorkspaceSearchAnswer,
} from "@/lib/wiki/workspace/workspace-search";
import { useRouter } from "@/components/wiki/project-link";
import { WorkspaceLocationGap } from "@/components/wiki/workspace-location-gap";
import { WorkspaceMapGeneration } from "@/components/wiki/workspace-map-generation";
import { WorkspaceSystemDiagram } from "@/components/wiki/workspace-system-diagram";

/** A Workspace read from its save location, or from its old entry while `location` is null. */
type ReadableSelection = {
  id: string;
  name: string;
  location: string | null;
  members: WorkspaceMemberStatus[];
  system: SystemDiagram;
  gap: null;
};
/** A Workspace whose save location cannot be read: its members are unknown. */
type GapSelection = { id: string; name: string; gap: LocationGap };

type Props = {
  workspaces: { id: string; name: string }[];
  /** The workspace on screen and what each member is right now; null when there is none yet. */
  selected: ReadableSelection | GapSelection | null;
  /** Every registered project, for the member picker. */
  projects: { path: string; name: string }[];
  currentPath: string | null;
};

type Editor = { mode: "create" | "edit"; name: string; picked: string[]; location: string };

const WORKSPACE_URL = "/wiki/workspace";

const LOCATION_PLACEHOLDER = "/home/you/workspaces/checkout  or  C:\\Users\\you\\workspaces\\checkout";
const LOCATION_HELP =
  "The exact absolute path of a folder on this machine. It is created if missing and must not already hold a workspace.json. The workspace's name and members are saved there; this machine keeps only the path.";
const workspaceUrl = (id: string): string => `${WORKSPACE_URL}?w=${encodeURIComponent(id)}`;

const FIELD =
  "w-full rounded-md border border-border bg-background px-3 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring";
const CHIP_WARN =
  "inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100";

/**
 * The **Workspace** view: a group of registered projects, how they relate
 * as one diagram, what each member is right now, and one search across their
 * wikis. Members stay
 * separate wikis, so a result names its project and opens at that project's
 * own address (`/p/<projectId>/wiki/…`), whichever project is current. A
 * member with no Project id to open under says so, and its results are not
 * links: nothing guesses where they live.
 */
export function WorkspaceView({ workspaces, selected, projects, currentPath }: Props) {
  const readable = selected?.gap === null ? selected : null;
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [editor, setEditor] = useState<Editor | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  /** Whether the form that moves the save location is open. */
  const [moving, setMoving] = useState(false);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [answer, setAnswer] = useState<{ query: string; result: WorkspaceSearchAnswer } | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  const ids = useId();

  const go = (url: string) =>
    startTransition(() => {
      router.push(url);
      router.refresh();
    });

  const startCreate = () => {
    setEditorError(null);
    setConfirmingDelete(false);
    setMoving(false);
    setEditor({ mode: "create", name: "", picked: [], location: "" });
  };
  const startEdit = () => {
    if (!readable) return;
    setEditorError(null);
    setConfirmingDelete(false);
    setMoving(false);
    setEditor({
      mode: "edit",
      name: readable.name,
      location: readable.location ?? "",
      // A member that is no longer registered has no project to tick, so
      // saving the list is also what removes it.
      picked: readable.members
        .filter((member) => member.gap?.kind !== "not-registered")
        .map((member) => member.path),
    });
  };

  const saveEditor = async () => {
    if (!editor) return;
    setEditorError(null);
    const input = { name: editor.name, members: editor.picked };
    const result =
      editor.mode === "edit" && selected
        ? await updateWorkspace({ id: selected.id, ...input })
        : await createWorkspace({ ...input, location: editor.location });
    if (!result.ok) {
      setEditorError(describeFailure(result, "Could not save the workspace"));
      return;
    }
    setEditor(null);
    setAnswer(null);
    go(workspaceUrl(result.data.id));
  };

  const move = async (location: string) => {
    if (!selected) return;
    setMoveError(null);
    const result = await moveWorkspace({ id: selected.id, location });
    if (!result.ok) {
      setMoveError(describeFailure(result, "Could not move the workspace"));
      return;
    }
    setMoving(false);
    go(workspaceUrl(result.data.id));
  };

  const remove = async () => {
    if (!selected) return;
    const result = await deleteWorkspace(selected.id);
    if (!result.ok) {
      setEditorError(describeFailure(result, "Could not delete the workspace"));
      return;
    }
    setConfirmingDelete(false);
    setAnswer(null);
    go(WORKSPACE_URL);
  };

  const runSearch = async () => {
    if (!selected || query.trim() === "") return;
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setSearching(true);
    setSearchError(null);
    const asked = query.trim();
    const result = await searchWorkspace(selected.id, asked, controller.signal);
    if (controller.signal.aborted) return;
    setSearching(false);
    if (!result.ok) {
      setSearchError(describeFailure(result, "Search failed"));
      return;
    }
    setAnswer({ query: asked, result: result.data });
  };

  const unregistered = readable?.members.filter((m) => m.gap?.kind === "not-registered").length ?? 0;

  return (
    <div
      role="region"
      aria-label="Workspace"
      tabIndex={0}
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="mx-auto w-full max-w-4xl px-5 pb-24 pt-10 sm:px-8">
        <div className="mb-2 flex items-center gap-2">
          <FolderGit2 className="size-4 text-muted-foreground" aria-hidden="true" />
          <span className="font-mono text-xs text-muted-foreground">this machine only</span>
        </div>
        <h1 className="text-2xl font-semibold">Workspace</h1>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">
          Group projects you have registered and search their wikis together. Each project keeps
          its own wiki, trunk and freshness; a workspace keeps its group in a folder you pick.
        </p>

        <div className="mt-6 flex flex-wrap items-center gap-2">
          {workspaces.length > 0 && selected && (
            <>
              <label htmlFor={`${ids}-pick`} className="sr-only">
                Workspace
              </label>
              <select
                id={`${ids}-pick`}
                value={selected.id}
                onChange={(event) => {
                  setAnswer(null);
                  setEditor(null);
                  setMoving(false);
                  go(workspaceUrl(event.target.value));
                }}
                className={`${FIELD} w-auto max-w-full`}
              >
                {workspaces.map((workspace) => (
                  <option key={workspace.id} value={workspace.id}>
                    {workspace.name}
                  </option>
                ))}
              </select>
              {/* One with no save location yet is read-only until it is moved over. */}
              {readable?.location && (
                <Button variant="outline" size="sm" onClick={startEdit}>
                  <Pencil className="size-3.5" aria-hidden="true" />
                  Edit
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setEditor(null);
                  setMoving(false);
                  setConfirmingDelete(true);
                }}
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
                Delete
              </Button>
            </>
          )}
          <Button size="sm" onClick={startCreate}>
            <Plus className="size-3.5" aria-hidden="true" />
            New workspace
          </Button>
        </div>

        {confirmingDelete && selected && (
          <div
            role="alertdialog"
            aria-labelledby={`${ids}-delete-title`}
            className="mt-4 rounded-lg border border-border bg-card p-4"
          >
            <p id={`${ids}-delete-title`} className="text-sm font-medium">
              Delete the workspace &ldquo;{selected.name}&rdquo;?
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Only the group is removed from this machine&rsquo;s list. Its projects, their wikis and the files in
              its save location are not touched.
            </p>
            <div className="mt-3 flex gap-2">
              <Button variant="destructive" size="sm" onClick={remove}>
                Delete workspace
              </Button>
              <Button variant="outline" size="sm" onClick={() => setConfirmingDelete(false)}>
                Cancel
              </Button>
            </div>
          </div>
        )}

        {editor && (
          <form
            className="mt-4 rounded-lg border border-border bg-card p-4"
            onSubmit={(event) => {
              event.preventDefault();
              void saveEditor();
            }}
          >
            <h2 className="text-sm font-semibold">
              {editor.mode === "edit" ? "Edit workspace" : "New workspace"}
            </h2>
            <label htmlFor={`${ids}-name`} className="mt-3 block text-xs font-medium">
              Name
            </label>
            <input
              id={`${ids}-name`}
              value={editor.name}
              onChange={(event) => setEditor({ ...editor, name: event.target.value })}
              placeholder="Checkout product"
              className={`${FIELD} mt-1`}
            />
            {editor.mode === "create" && (
              <LocationField
                id={`${ids}-location`}
                value={editor.location}
                onChange={(location) => setEditor({ ...editor, location })}
              />
            )}
            <fieldset className="mt-4">
              <legend className="text-xs font-medium">Projects</legend>
              {projects.length === 0 ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  No project is registered yet. Add one from the project switcher first.
                </p>
              ) : (
                <ul className="mt-1 space-y-1">
                  {projects.map((project) => {
                    const checked = editor.picked.includes(project.path);
                    return (
                      <li key={project.path}>
                        <label className="flex cursor-pointer items-start gap-2 rounded px-1 py-1 text-sm hover:bg-muted/50">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setEditor({
                                ...editor,
                                picked: checked
                                  ? editor.picked.filter((path) => path !== project.path)
                                  : [...editor.picked, project.path],
                              })
                            }
                            className="mt-1"
                          />
                          <span className="min-w-0">
                            <span className="font-medium">{project.name}</span>
                            <span className="block break-all font-mono text-xs text-muted-foreground">
                              {project.path}
                            </span>
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </fieldset>
            {editor.mode === "edit" && unregistered > 0 && (
              <p className="mt-3 text-xs text-muted-foreground">
                Saving removes {unregistered} member{unregistered === 1 ? "" : "s"} that{" "}
                {unregistered === 1 ? "is" : "are"} no longer registered.
              </p>
            )}
            {editorError && (
              <p role="alert" className="mt-3 text-xs text-destructive">
                {editorError}
              </p>
            )}
            <div className="mt-4 flex gap-2">
              <Button type="submit" size="sm">
                {editor.mode === "edit" ? "Save" : "Create workspace"}
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={() => setEditor(null)}>
                Cancel
              </Button>
            </div>
          </form>
        )}

        {!editor && editorError && (
          <p role="alert" className="mt-3 text-xs text-destructive">
            {editorError}
          </p>
        )}

        {!selected && !editor && (
          <p className="mt-8 rounded-lg border border-dashed border-border p-6 text-sm text-muted-foreground">
            No workspace yet. Create one to search several projects&rsquo; wikis with one query.
          </p>
        )}

        {selected?.gap && <WorkspaceLocationGap gap={selected.gap} />}

        {readable && !readable.location && (
          <section
            aria-labelledby={`${ids}-move-over-title`}
            data-move-over
            className="mt-6 rounded-lg border border-amber-300 bg-amber-50 p-4 text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-50"
          >
            <h2 id={`${ids}-move-over-title`} className="text-sm font-semibold">
              Pick a save location for {readable.name}
            </h2>
            <p className="mt-1 text-xs">
              This workspace was made before workspaces had a folder of their own. Until it has one it is read-only:
              search and the diagram work, editing does not.
            </p>
            <LocationForm id={`${ids}-move-over`} submitLabel="Save it here" error={moveError} onSubmit={move} />
          </section>
        )}

        {readable?.location && (
          <div className="mt-4 text-xs text-muted-foreground" data-save-location>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>Saved in</span>
              <code className="break-all font-mono text-foreground">{readable.location}</code>
              {!moving && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setEditor(null);
                    setConfirmingDelete(false);
                    setMoveError(null);
                    setMoving(true);
                  }}
                >
                  <FolderInput className="size-3.5" aria-hidden="true" />
                  Move
                </Button>
              )}
            </div>
            {moving && (
              <div className="mt-2 rounded-lg border border-border bg-card p-4 text-foreground">
                <h2 className="text-sm font-semibold">Move to another folder</h2>
                <p className="mt-1 text-xs text-muted-foreground">
                  Its files are copied there, the stored path changes, and the old copies are removed.
                </p>
                <LocationForm
                  id={`${ids}-move`}
                  submitLabel="Move workspace"
                  error={moveError}
                  onSubmit={move}
                  onCancel={() => setMoving(false)}
                />
              </div>
            )}
          </div>
        )}

        {readable && (
          <>
            <WorkspaceSystemDiagram
              diagram={readable.system}
              titleId={`${ids}-system-title`}
              mapUrl={workspaceMapWikiUrl(readable.id)}
            />

            <section aria-labelledby={`${ids}-search-title`} className="mt-8">
              <h2 id={`${ids}-search-title`} className="text-base font-semibold">
                Search {readable.name}
              </h2>
              <form
                role="search"
                className="mt-2 flex gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void runSearch();
                }}
              >
                <label htmlFor={`${ids}-query`} className="sr-only">
                  Search every member&rsquo;s wiki
                </label>
                <input
                  id={`${ids}-query`}
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search page text and capabilities in every member…"
                  className={FIELD}
                />
                <Button type="submit" disabled={searching || query.trim() === ""}>
                  <Search className="size-3.5" aria-hidden="true" />
                  {searching ? "Searching…" : "Search"}
                </Button>
              </form>
              {searchError && (
                <p role="alert" className="mt-2 text-xs text-destructive">
                  {searchError}
                </p>
              )}
              {answer && (
                <SearchResults
                  query={answer.query}
                  members={answer.result.members}
                  currentPath={currentPath}
                />
              )}
            </section>

            <WorkspaceMapGeneration key={readable.id} workspaceId={readable.id} members={readable.members} />

            <section aria-labelledby={`${ids}-members-title`} className="mt-10">
              <h2 id={`${ids}-members-title`} className="text-base font-semibold">
                Members
              </h2>
              <p className="mt-1 text-xs text-muted-foreground">
                Read just now from each project&rsquo;s own checkout. Nothing here is stored.
              </p>
              <ul className="mt-3 space-y-2">
                {readable.members.map((member) => (
                  <MemberRow key={member.identity} member={member} current={member.path === currentPath} />
                ))}
              </ul>
            </section>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * A save location typed as an exact absolute path: a browser cannot hand the
 * server the path of a folder it picked.
 */
function LocationField({ id, value, onChange }: { id: string; value: string; onChange: (value: string) => void }) {
  return (
    <>
      <label htmlFor={id} className="mt-3 block text-xs font-medium">
        Save location
      </label>
      <input
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={LOCATION_PLACEHOLDER}
        aria-describedby={`${id}-help`}
        spellCheck={false}
        autoComplete="off"
        className={`${FIELD} mt-1 font-mono text-foreground`}
      />
      <p id={`${id}-help`} className="mt-1 text-xs opacity-80">
        {LOCATION_HELP}
      </p>
    </>
  );
}

function LocationForm({
  id,
  submitLabel,
  error,
  onSubmit,
  onCancel,
}: {
  id: string;
  submitLabel: string;
  error: string | null;
  onSubmit: (location: string) => Promise<void>;
  onCancel?: () => void;
}) {
  const [location, setLocation] = useState("");
  const [saving, setSaving] = useState(false);
  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        setSaving(true);
        await onSubmit(location);
        setSaving(false);
      }}
    >
      <LocationField id={`${id}-location`} value={location} onChange={setLocation} />
      {error && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="mt-3 flex gap-2">
        <Button type="submit" size="sm" disabled={saving || location.trim() === ""}>
          {submitLabel}
        </Button>
        {onCancel && (
          <Button type="button" variant="outline" size="sm" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

function MemberRow({ member, current }: { member: WorkspaceMemberStatus; current: boolean }) {
  return (
    <li className="rounded-lg border border-border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">{member.name}</span>
        {current && (
          <span className="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">
            current project
          </span>
        )}
        {member.gap ? (
          <span className={CHIP_WARN}>
            <TriangleAlert className="size-3" aria-hidden="true" />
            Not searched
          </span>
        ) : (
          member.pages !== null && (
            <span className="text-xs tabular-nums text-muted-foreground">
              {member.pages} page{member.pages === 1 ? "" : "s"}
            </span>
          )
        )}
        {member.offTrunk && (
          <span className={CHIP_WARN}>
            <GitBranch className="size-3" aria-hidden="true" />
            Checkout is off the trunk
          </span>
        )}
      </div>
      <p className="mt-1 break-all font-mono text-xs text-muted-foreground">{member.path}</p>
      {member.gap && <p className="mt-2 text-sm">{member.gap.message}</p>}
      {(member.trunkBasis || member.basisFailure || member.head) && (
        <dl className="mt-2 flex flex-wrap gap-x-6 gap-y-1 text-xs">
          <div className="flex gap-1.5">
            <dt className="text-muted-foreground">Trunk basis</dt>
            <dd className={member.trunkBasis ? "font-mono" : ""}>
              {member.trunkBasis ?? member.basisFailure ?? "unknown"}
            </dd>
          </div>
          {member.head && (
            <div className="flex gap-1.5">
              <dt className="text-muted-foreground">HEAD</dt>
              <dd className="font-mono">{member.head}</dd>
            </div>
          )}
        </dl>
      )}
      {member.trunkBasis && member.basisFailure && (
        <p className="mt-2 text-xs text-muted-foreground">{member.basisFailure}</p>
      )}
    </li>
  );
}

const HIT =
  "block w-full rounded-md px-3 py-2 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * One result: a link to the member's own address for it, which loads in full
 * because the header and the sidebar hold the current project's state; text
 * when the member has no Project id to open it under.
 */
function Hit({
  member,
  wikiUrl,
  children,
}: {
  member: MemberSearchResult;
  wikiUrl: string;
  children: React.ReactNode;
}) {
  if (!member.projectId) return <div className={`${HIT} hover:bg-transparent`}>{children}</div>;
  return (
    <a href={inProject(member.projectId, wikiUrl)} className={HIT}>
      {children}
    </a>
  );
}

function SearchResults({
  query,
  members,
  currentPath,
}: {
  query: string;
  members: MemberSearchResult[];
  currentPath: string | null;
}) {
  const searched = members.filter((member) => !member.gap);
  const skipped = members.length - searched.length;
  const hits = members.reduce((n, m) => n + m.pages.length + m.capabilities.length, 0);
  return (
    <div className="mt-4">
      <p role="status" className="text-xs text-muted-foreground">
        {hits} result{hits === 1 ? "" : "s"} for &ldquo;{query}&rdquo; in {searched.length} of{" "}
        {members.length} member{members.length === 1 ? "" : "s"}
        {skipped > 0 && ` · ${skipped} not searched`}
      </p>
      <div className="mt-3 space-y-4">
        {members.map((member) => (
          <section
            key={member.identity}
            aria-label={`Results in ${member.name}`}
            className="rounded-lg border border-border"
          >
            <div className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/20 px-4 py-2">
              <h3 className="text-sm font-semibold">{member.name}</h3>
              {member.projectId && member.path !== currentPath && (
                <span className="text-xs text-muted-foreground">results open in this project</span>
              )}
            </div>
            <div className="p-2">
              {member.gap && (
                <p className="flex items-start gap-2 px-2 py-2 text-sm">
                  <TriangleAlert
                    className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                    aria-hidden="true"
                  />
                  <span>Not searched. {member.gap.message}</span>
                </p>
              )}
              {member.unopenable && (
                <p data-unopenable className="flex items-start gap-2 px-2 py-2 text-sm">
                  <TriangleAlert
                    className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                    aria-hidden="true"
                  />
                  <span>Results cannot be opened. {member.unopenable}</span>
                </p>
              )}
              {member.failures.map((failure) => (
                <p key={failure.search} className="px-2 py-1 text-xs text-destructive">
                  {failure.message}
                </p>
              ))}
              {!member.gap &&
                member.failures.length === 0 &&
                member.pages.length === 0 &&
                member.capabilities.length === 0 && (
                  <p className="px-2 py-2 text-sm text-muted-foreground">No matches.</p>
                )}
              {member.pages.length > 0 && (
                <ul aria-label={`Pages in ${member.name}`}>
                  {member.pages.map((hit) => (
                    <li key={`${hit.slug}-${hit.heading ?? ""}`}>
                      <Hit
                        member={member}
                        wikiUrl={withSearchParams(pageUrl({ id: hit.id, title: hit.pageTitle, slug: hit.slug }), {
                          h: hit.heading ?? undefined,
                        })}
                      >
                        <span className="text-sm font-medium">{hit.pageTitle}</span>
                        {hit.heading && (
                          <span className="text-sm text-muted-foreground"> · {hit.heading}</span>
                        )}
                        <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">
                          {hit.passage}
                        </span>
                        {hit.missing.length > 0 && (
                          <span className="mt-0.5 block text-xs text-muted-foreground">
                            Partial match, without: {hit.missing.join(", ")}
                          </span>
                        )}
                      </Hit>
                    </li>
                  ))}
                </ul>
              )}
              {member.capabilities.length > 0 && (
                <ul aria-label={`Capabilities in ${member.name}`} className="mt-1">
                  {member.capabilities.map((hit) => (
                    <li key={`${hit.path}#${hit.symbol}`}>
                      <Hit member={member} wikiUrl={slugPageUrl(hit.page.slug)}>
                        <span className="font-mono text-xs">
                          {hit.path} # {hit.symbol}
                        </span>
                        <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">
                          {hit.purpose}
                        </span>
                        <span className="mt-0.5 block text-xs text-muted-foreground">
                          Capability on {hit.page.title}
                          {hit.stale && " · code changed since this was written"}
                          {hit.checkoutBehind && " · not verified in this checkout"}
                        </span>
                      </Hit>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
