"use client";

import { useId, useRef, useState, useTransition } from "react";
import { FolderGit2, FolderInput, GitBranch, Pencil, Search, Settings, Trash2, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { describeFailure } from "@/lib/http/action-result";
import { pageUrl, slugPageUrl, withSearchParams } from "@/lib/wiki/page/page-url";
import type { LocationGap } from "@/lib/projects/workspace-location";
import { inProject } from "@/lib/wiki/placement/reader-url";
import type { WorkspaceMemberStatus } from "@/lib/wiki/workspace/members";
import { workspaceMapUrl, workspaceUrl, WORKSPACES_URL } from "@/lib/wiki/workspace/workspace-url";
import type { SystemDiagram } from "@/lib/wiki/workspace/system-diagram";
import { deleteWorkspace, moveWorkspace, searchWorkspace, updateWorkspace } from "@/lib/wiki/workspace/workspace-client";
import type {
  MemberSearchResult,
  WorkspaceSearchAnswer,
} from "@/lib/wiki/workspace/workspace-search";
import { Link, useRouter } from "@/components/wiki/project-link";
import { FIELD, LocationForm, WorkspaceEditor, type WorkspaceDraft } from "@/components/wiki/workspace-editor";
import { WorkspaceLocationGap } from "@/components/wiki/workspace-location-gap";
import { WorkspaceMapGeneration } from "@/components/wiki/workspace-map-generation";
import { WorkspaceSystemDiagram } from "@/components/wiki/workspace-system-diagram";

/** A Workspace read from its save location, or from its old entry while `location` is null. */
export type ReadableSelection = {
  id: string;
  name: string;
  location: string | null;
  members: WorkspaceMemberStatus[];
  /** Drawn on the Overview only; the other screens do not read it. */
  system: SystemDiagram | null;
  gap: null;
};
/** A Workspace whose save location cannot be read: its members are unknown. */
export type GapSelection = { id: string; name: string; gap: LocationGap };

/** The screens of a Workspace this view draws; its Feature map is `WorkspaceFeatureMap`. */
export type WorkspaceViewSection = "overview" | "projects" | "settings";

type Props = {
  section: WorkspaceViewSection;
  /** The Workspace on screen and what each member is right now. */
  selected: ReadableSelection | GapSelection;
  /** Every registered project, for the member picker. */
  projects: { path: string; name: string }[];
};

type Editing = "rename" | "members";

const CHIP_WARN =
  "inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100";
const LINK = "font-medium text-primary underline-offset-2 hover:underline";
/**
 * A name the user typed may be one unbroken word as long as the store allows
 * (80 characters): it breaks anywhere rather than push a phone's screen sideways.
 */
const WRAP = "[overflow-wrap:anywhere]";

const HEADINGS: Record<WorkspaceViewSection, string | null> = {
  overview: null,
  projects: "Projects",
  settings: "Settings",
};

/**
 * One screen of a **Workspace**: its Overview (how its members relate, as one
 * diagram, and one search across their wikis), its Projects (what each member
 * is right now) or its Settings (its name, its save location, its removal).
 * Members stay separate wikis, so a result names its project and opens at
 * that project's own address (`/p/<projectId>/wiki/…`): nothing here reads or
 * changes the app's current project. A member with no Project id to open
 * under says so, and its results are not links: nothing guesses where they live.
 */
export function WorkspaceView({ section, selected, projects }: Props) {
  const readable = selected.gap === null ? selected : null;
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [editing, setEditing] = useState<Editing | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  /** Whether the form that moves the save location is open. */
  const [moving, setMoving] = useState(false);
  const [moveError, setMoveError] = useState<string | null>(null);
  const ids = useId();

  const refresh = () => startTransition(() => router.refresh());

  const startEditing = (what: Editing) => {
    setEditorError(null);
    setConfirmingDelete(false);
    setMoving(false);
    setEditing(what);
  };

  const saveEdit = async (draft: WorkspaceDraft) => {
    setEditorError(null);
    const result = await updateWorkspace(
      editing === "rename" ? { id: selected.id, name: draft.name } : { id: selected.id, members: draft.picked },
    );
    if (!result.ok) {
      setEditorError(describeFailure(result, "Could not save the workspace"));
      return;
    }
    setEditing(null);
    refresh();
  };

  const move = async (location: string) => {
    setMoveError(null);
    const result = await moveWorkspace({ id: selected.id, location });
    if (!result.ok) {
      setMoveError(describeFailure(result, "Could not move the workspace"));
      return;
    }
    setMoving(false);
    refresh();
  };

  const remove = async () => {
    const result = await deleteWorkspace(selected.id);
    if (!result.ok) {
      setEditorError(describeFailure(result, "Could not delete the workspace"));
      return;
    }
    setConfirmingDelete(false);
    startTransition(() => {
      router.push(WORKSPACES_URL);
      router.refresh();
    });
  };

  const unregistered = readable?.members.filter((m) => m.gap?.kind === "not-registered").length ?? 0;
  const heading = HEADINGS[section];

  return (
    <div
      role="region"
      aria-label={heading ? `Workspace ${heading.toLowerCase()}` : "Workspace"}
      tabIndex={0}
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="mx-auto w-full max-w-4xl px-4 pb-24 pt-8 sm:px-8 sm:pt-10">
        <div className="mb-2 flex items-center gap-2">
          <FolderGit2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className={`min-w-0 font-mono text-xs text-muted-foreground ${WRAP}`}>
            {heading ? selected.name : "Workspace"} · this machine only
          </span>
        </div>
        <h1 className={`text-2xl font-semibold ${WRAP}`}>{heading ?? selected.name}</h1>
        {section === "overview" && (
          <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">
            {readable
              ? `${readable.members.length} project${readable.members.length === 1 ? "" : "s"}, each with its own wiki, trunk and freshness, and one search across their wikis.`
              : "Each project keeps its own wiki, trunk and freshness; a workspace keeps its group in a folder you pick."}
          </p>
        )}
        {section === "projects" && (
          <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">
            Read just now from each project&rsquo;s own checkout. Nothing here is stored.
          </p>
        )}

        {selected.gap && <WorkspaceLocationGap gap={selected.gap} />}

        {section === "overview" && readable && !readable.location && (
          <p data-move-over className="mt-6 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-50">
            This workspace has no save location yet, so it is read-only: search and the diagram work, editing does not.{" "}
            <Link href={workspaceUrl(readable.id, "settings")} className="font-medium underline underline-offset-2">
              Pick one in Settings
            </Link>
            .
          </p>
        )}

        {section === "overview" && readable && (
          <>
            {readable.system && (
              <WorkspaceSystemDiagram
                diagram={readable.system}
                titleId={`${ids}-system-title`}
                mapUrl={workspaceMapUrl(readable.id)}
              />
            )}
            <WorkspaceSearch key={`search:${readable.id}`} workspace={readable} />
            <WorkspaceMapGeneration key={`generation:${readable.id}`} workspaceId={readable.id} members={readable.members} />
          </>
        )}

        {section === "projects" && readable && (
          <>
            {/* One with no save location yet is read-only until it is moved over. */}
            {readable.location && editing !== "members" && (
              <div className="mt-4">
                <Button variant="outline" size="sm" onClick={() => startEditing("members")}>
                  <Pencil className="size-3.5" aria-hidden="true" />
                  Edit projects
                </Button>
              </div>
            )}
            {editing === "members" && (
              <WorkspaceEditor
                mode="members"
                initial={{
                  name: readable.name,
                  location: "",
                  // A member that is no longer registered has no project to tick, so
                  // saving the list is also what removes it.
                  picked: readable.members
                    .filter((member) => member.gap?.kind !== "not-registered")
                    .map((member) => member.path),
                }}
                projects={projects}
                unregistered={unregistered}
                error={editorError}
                onSubmit={(draft) => void saveEdit(draft)}
                onCancel={() => setEditing(null)}
              />
            )}
            <ul aria-label="Projects" className="mt-6 space-y-2">
              {readable.members.map((member) => (
                <MemberRow key={member.identity} member={member} />
              ))}
            </ul>
          </>
        )}

        {section === "settings" && (
          <>
            {readable && (
              <section className="mt-8">
                <h2 className="text-base font-semibold">
                  Name
                </h2>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <span className={`min-w-0 text-sm ${WRAP}`}>{readable.name}</span>
                  {readable.location && editing !== "rename" && (
                    <Button variant="outline" size="sm" onClick={() => startEditing("rename")}>
                      <Pencil className="size-3.5" aria-hidden="true" />
                      Rename
                    </Button>
                  )}
                </div>
                {editing === "rename" && (
                  <WorkspaceEditor
                    mode="rename"
                    initial={{ name: readable.name, location: "", picked: [] }}
                    projects={projects}
                    error={editorError}
                    onSubmit={(draft) => void saveEdit(draft)}
                    onCancel={() => setEditing(null)}
                  />
                )}
              </section>
            )}

            {readable && !readable.location && (
              <section
                aria-labelledby={`${ids}-move-over-title`}
                data-move-over
                className="mt-6 rounded-lg border border-amber-300 bg-amber-50 p-4 text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-50"
              >
                <h2 id={`${ids}-move-over-title`} className={`text-sm font-semibold ${WRAP}`}>
                  Pick a save location for {readable.name}
                </h2>
                <p className="mt-1 text-xs">
                  This workspace was made before workspaces had a folder of their own. Until it has one it is
                  read-only: search and the diagram work, editing does not.
                </p>
                <LocationForm id={`${ids}-move-over`} submitLabel="Save it here" error={moveError} onSubmit={move} />
              </section>
            )}

            {readable?.location && (
              <section className="mt-8" data-save-location>
                <h2 className="text-base font-semibold">
                  Save location
                </h2>
                <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <span>Saved in</span>
                  <code className="break-all font-mono text-foreground">{readable.location}</code>
                  {!moving && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setEditing(null);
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
                    <h3 className="text-sm font-semibold">Move to another folder</h3>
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
              </section>
            )}

            <section aria-labelledby={`${ids}-delete-section`} className="mt-8">
              <h2 id={`${ids}-delete-section`} className="text-base font-semibold">
                Remove from this machine
              </h2>
              <p className="mt-1 max-w-2xl text-xs text-muted-foreground">
                Only the group is removed from this machine&rsquo;s list. Its projects, their wikis and the files in its
                save location are not touched.
              </p>
              {!confirmingDelete && (
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-3"
                  onClick={() => {
                    setEditing(null);
                    setMoving(false);
                    setConfirmingDelete(true);
                  }}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  Delete
                </Button>
              )}
              {confirmingDelete && (
                <div
                  role="alertdialog"
                  aria-labelledby={`${ids}-delete-title`}
                  className="mt-3 rounded-lg border border-border bg-card p-4"
                >
                  <p id={`${ids}-delete-title`} className={`text-sm font-medium ${WRAP}`}>
                    Delete the workspace &ldquo;{selected.name}&rdquo;?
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
              {!editing && editorError && (
                <p role="alert" className="mt-3 text-xs text-destructive">
                  {editorError}
                </p>
              )}
            </section>
          </>
        )}

        {section !== "settings" && selected.gap && (
          <p className="mt-4 text-sm">
            <Link href={workspaceUrl(selected.id, "settings")} className={LINK}>
              <Settings className="mr-1 inline size-3.5 align-[-2px]" aria-hidden="true" />
              Delete it in Settings
            </Link>{" "}
            <span className="text-muted-foreground">to take it off this machine&rsquo;s list.</span>
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * One query across every member's wiki. Keyed by Workspace where it is
 * mounted, so a result is never shown under another Workspace.
 */
function WorkspaceSearch({ workspace }: { workspace: ReadableSelection }) {
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [answer, setAnswer] = useState<{ query: string; result: WorkspaceSearchAnswer } | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  const ids = useId();

  const runSearch = async () => {
    if (query.trim() === "") return;
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setSearching(true);
    setSearchError(null);
    const asked = query.trim();
    const result = await searchWorkspace(workspace.id, asked, controller.signal);
    if (controller.signal.aborted) return;
    setSearching(false);
    if (!result.ok) {
      setSearchError(describeFailure(result, "Search failed"));
      return;
    }
    setAnswer({ query: asked, result: result.data });
  };

  return (
    <section aria-labelledby={`${ids}-search-title`} className="mt-8">
      <h2 id={`${ids}-search-title`} className={`text-base font-semibold ${WRAP}`}>
        Search {workspace.name}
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
      {answer && <SearchResults query={answer.query} members={answer.result.members} />}
    </section>
  );
}

function MemberRow({ member }: { member: WorkspaceMemberStatus }) {
  return (
    <li className="rounded-lg border border-border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`min-w-0 text-sm font-semibold ${WRAP}`}>{member.name}</span>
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

function SearchResults({ query, members }: { query: string; members: MemberSearchResult[] }) {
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
              <h3 className={`min-w-0 text-sm font-semibold ${WRAP}`}>{member.name}</h3>
              {member.projectId && (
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
