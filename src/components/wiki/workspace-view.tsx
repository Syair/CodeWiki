"use client";

import { Suspense, useId, useState, useTransition } from "react";
import { ArrowUpRight, FolderGit2, FolderInput, GitBranch, Pencil, Settings, Trash2, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { describeFailure } from "@/lib/http/action-result";
import type { LocationGap } from "@/lib/projects/workspace-location";
import type { MemberCard } from "@/lib/wiki/workspace/member-cards";
import { workspaceMapUrl, workspaceUrl, WORKSPACES_URL } from "@/lib/wiki/workspace/workspace-url";
import type { SystemDiagram } from "@/lib/wiki/workspace/system-diagram";
import { deleteWorkspace, moveWorkspace, updateWorkspace } from "@/lib/wiki/workspace/workspace-client";
import { Link, useRouter } from "@/components/wiki/project-link";
import { LocationForm, WorkspaceEditor, type WorkspaceDraft } from "@/components/wiki/workspace-editor";
import { WorkspaceDiscoverySummary } from "@/components/wiki/workspace-discovery-summary";
import { WorkspaceGenerationSummary } from "@/components/wiki/workspace-generation-summary";
import { WorkspaceLocationGap } from "@/components/wiki/workspace-location-gap";
import { WorkspaceMapGeneration } from "@/components/wiki/workspace-map-generation";
import { WorkspaceSearchForm } from "@/components/wiki/workspace-search-view";
import { WorkspaceSystemDiagram } from "@/components/wiki/workspace-system-diagram";
import { useWorkspacePlace } from "./workspace-place";

/** A Workspace read from its save location, or from its old entry while `location` is null. */
export type ReadableSelection = {
  id: string;
  name: string;
  location: string | null;
  members: MemberCard[];
  /** Drawn on the Overview only; the other screens do not read it. */
  system: SystemDiagram | Promise<SystemDiagram> | null;
  gap: null;
};
/** A Workspace whose save location cannot be read: its members are unknown. */
export type GapSelection = { id: string; name: string; gap: LocationGap };

/** The screens of a Workspace this view draws; its Feature map and Search have their own. */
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

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * One screen of a **Workspace** (COD-302): its Overview (how its members
 * relate, as one diagram, what each one is and what needs doing, and the way
 * into search), its Projects (each member's status and wiki, membership, and
 * Feature map generation) or its Settings (its name, its save location, its
 * removal from this machine). Members stay separate wikis: nothing here reads
 * or changes the app's current project, and nothing writes into a member's
 * wiki.
 */
export function WorkspaceView({ section, selected, projects }: Props) {
  const place = useWorkspacePlace();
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
      {/* The Overview is read for its diagram, so it takes the room one needs; the other screens are lists and forms. */}
      <div className={`mx-auto w-full px-4 pb-24 pt-8 sm:px-8 sm:pt-10 ${section === "overview" ? "max-w-[99rem]" : "max-w-4xl"}`}>
        <div className="mb-2 flex items-center gap-2">
          <FolderGit2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className={`min-w-0 font-mono text-xs text-muted-foreground ${WRAP}`}>
            {heading ? selected.name : "Workspace"} · this machine only
          </span>
        </div>
        <h1 className={`text-3xl font-semibold tracking-tight ${WRAP}`}>{heading ?? selected.name}</h1>
        {section === "overview" && (
          <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground" data-project-count>
            {readable
              ? `${plural(readable.members.length, "project")}, each with its own wiki, trunk and freshness.`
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
            <section aria-labelledby={`${ids}-search-title`} className="mt-6">
              <h2 id={`${ids}-search-title`} className={`text-base font-semibold ${WRAP}`}>
                Search {readable.name}
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Search finds matches across projects. <Link href={workspaceUrl(readable.id, "ask")} className={LINK}>Ask</Link>{" "}
                answers questions with citations. <Link href={workspaceUrl(readable.id, "impact")} className={LINK}>Impact</Link>{" "}
                traces what a change could affect.
              </p>
              <WorkspaceSearchForm workspace={readable} idPrefix={`${ids}-search`} />
            </section>
            {readable.system && (
              <Suspense key={readable.id} fallback={
                <p role="status" className="mt-8 rounded-lg border border-border p-4 text-sm text-muted-foreground">
                  Reading connections between projects…
                </p>
              }>
                <WorkspaceSystemDiagram
                  key={workspaceMapUrl(readable.id, place)}
                  diagram={readable.system}
                  titleId={`${ids}-system-title`}
                  workspaceId={readable.id}
                />
              </Suspense>
            )}
            <MemberGlance workspace={readable} titleId={`${ids}-glance-title`} />
            <WorkspaceGenerationSummary key={`generation:${readable.id}`} workspaceId={readable.id} />
            <WorkspaceDiscoverySummary key={`discovery:${readable.id}`} workspaceId={readable.id} />
          </>
        )}

        {section === "projects" && readable && (
          <>
            {(place.feature || place.external || place.connection) && (
              <Link href={workspaceMapUrl(readable.id, place)} className={`mt-3 inline-block text-sm ${LINK}`}>
                Return to the selection on the Feature map
              </Link>
            )}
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
            <WorkspaceMapGeneration key={`generation:${readable.id}`} workspaceId={readable.id} members={readable.members} />
          </>
        )}

        {section === "settings" && (
          <>
            {readable && (
              <section className="mt-8">
                <h2 className="text-base font-semibold">Name</h2>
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
                <h2 className="text-base font-semibold">Save location</h2>
                <p className="mt-1 max-w-2xl text-xs text-muted-foreground">
                  The folder that holds this workspace&rsquo;s <code className="font-mono">workspace.json</code> (its
                  name and projects) and <code className="font-mono">workspace-map.json</code> (its Externals,
                  Connections and Hand-overs between projects).
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <span>Saved in</span>
                  <code data-location-path className="break-all font-mono text-foreground">
                    {readable.location}
                  </code>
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

            <section aria-labelledby={`${ids}-delete-section`} className="mt-8" data-remove-workspace>
              <h2 id={`${ids}-delete-section`} className="text-base font-semibold">
                Remove from this machine
              </h2>
              <p className="mt-1 max-w-2xl text-xs text-muted-foreground">
                This removes the workspace from this machine&rsquo;s list of workspaces, and nothing else. Its projects
                stay registered, with their wikis, Pages and Feature maps unchanged, and the files in its save
                location, its <code className="font-mono">workspace.json</code> and{" "}
                <code className="font-mono">workspace-map.json</code>, stay where they are.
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

/** What a member's Feature map is, in words. */
function mapWords(member: MemberCard): string | null {
  if (member.map === "ok") return plural(member.features ?? 0, "Feature");
  if (member.map === "none") return "No Feature map yet";
  if (member.map === "unreadable") return "Feature map cannot be read";
  return null;
}

/**
 * Every member at a glance, for the Overview: the readable ones and the gaps
 * side by side, so one member that cannot be read never hides the others,
 * and what can be done about each, which is always done on the Projects
 * screen or in the member's own wiki.
 */
function MemberGlance({ workspace, titleId }: { workspace: ReadableSelection; titleId: string }) {
  const { members } = workspace;
  const unreadable = members.filter((member) => member.gap).length;
  const withoutMap = members.filter((member) => member.map === "none" || member.map === "unreadable").length;
  const projectsUrl = workspaceUrl(workspace.id, "projects", useWorkspacePlace());
  return (
    <section aria-labelledby={titleId} className="mt-10" data-member-glance>
      <h2 id={titleId} className="text-base font-semibold">
        Projects
      </h2>
      <p className="mt-1 text-xs text-muted-foreground">
        {members.length - unreadable} of {plural(members.length, "project")} can be read
        {withoutMap > 0 && ` · ${withoutMap} without a Feature map to read`}.
      </p>
      {members.length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground">This workspace has no projects.</p>
      ) : (
        <ul aria-label="Projects at a glance" className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {members.map((member) => (
            <li key={member.identity} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-border bg-card px-4 py-3 text-sm shadow-xs">
              <span className={`min-w-0 font-medium ${WRAP}`}>{member.name}</span>
              {member.gap ? (
                <span className={CHIP_WARN}>
                  <TriangleAlert className="size-3" aria-hidden="true" />
                  Cannot be read
                </span>
              ) : (
                <span className="text-xs text-muted-foreground">{mapWords(member)}</span>
              )}
              <span className="ml-auto text-xs">
                {member.gap || member.map !== "ok" ? (
                  <Link href={projectsUrl} className={LINK}>
                    {/* Only a missing map is generated: generation never writes over one it cannot read. */}
                    {member.map === "none" ? "Generate it in Projects" : "See why in Projects"}
                  </Link>
                ) : (
                  member.wikiUrl && (
                    <a href={member.wikiUrl} aria-label={`Open ${member.name}'s own wiki`} className={LINK}>
                      Open its wiki
                    </a>
                  )
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function MemberRow({ member }: { member: MemberCard }) {
  const map = mapWords(member);
  return (
    <li className="rounded-lg border border-border bg-card p-4 shadow-xs" data-member-card={member.identity}>
      <div className="flex flex-wrap items-center gap-2">
        <span className={`min-w-0 text-sm font-semibold ${WRAP}`}>{member.name}</span>
        {member.gap ? (
          <span className={CHIP_WARN}>
            <TriangleAlert className="size-3" aria-hidden="true" />
            Not searched
          </span>
        ) : (
          member.pages !== null && (
            <span className="text-xs tabular-nums text-muted-foreground">{plural(member.pages, "page")}</span>
          )
        )}
        {map && <span className="text-xs text-muted-foreground">· {map}</span>}
        {member.offTrunk && (
          <span className={CHIP_WARN}>
            <GitBranch className="size-3" aria-hidden="true" />
            Checkout is off the trunk
          </span>
        )}
        {member.wikiUrl && (
          // A full load: the reader's client state belongs to the project it opens.
          <a
            href={member.wikiUrl}
            aria-label={`Open ${member.name}'s own wiki`}
            className={`ml-auto inline-flex items-center gap-1 text-sm ${LINK}`}
          >
            Open its wiki
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </a>
        )}
      </div>
      <p className="mt-1 break-all font-mono text-xs text-muted-foreground">{member.path}</p>
      {member.gap && <p className={`mt-2 text-sm ${WRAP}`}>{member.gap.message}</p>}
      {member.mapProblem && (
        <p className={`mt-2 text-xs text-muted-foreground ${WRAP}`} data-map-problem>
          {member.mapProblem}
        </p>
      )}
      {/* Its words name paths, one of them perhaps a single unbroken directory name. */}
      {member.wikiNote && (
        <p className={`mt-2 text-xs text-muted-foreground ${WRAP}`} data-wiki-note>
          {member.wikiNote}
        </p>
      )}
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
