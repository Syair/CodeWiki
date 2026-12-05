"use client";

import { useId, useState, useTransition } from "react";
import { Blocks, Pencil, Plus, Trash2, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { describeFailure } from "@/lib/http/action-result";
import {
  addExternal,
  editExternal,
  removeExternal,
  type ExternalFields,
  type WorkspaceMapWritten,
} from "@/lib/wiki/workspace/workspace-client";
import {
  EXTERNAL_KEY_RULE,
  EXTERNAL_KIND_LABELS,
  EXTERNAL_KINDS,
  MAX_EXTERNAL_KEY_CHARS,
  MAX_EXTERNAL_NAME_CHARS,
  MAX_EXTERNAL_NOTE_CHARS,
  type External,
  type ExternalKind,
} from "@/lib/wiki/workspace/workspace-map-file";
import { externalAnchor, type WorkspaceConnection } from "@/lib/wiki/workspace/workspace-map";
// Types only: the file is read on the server.
import type { WorkspaceMapState } from "@/lib/wiki/workspace/workspace-map-store";
import type { ActionResult } from "@/lib/http/action-result";
import { useRouter } from "@/components/wiki/project-link";
import { connectionSentence, MARK_CHIP } from "@/components/wiki/workspace-connection-words";

const FIELD =
  "w-full rounded-md border border-border bg-background px-3 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring";
const LABEL = "block text-xs font-medium";

type Draft = ExternalFields & { key: string };
type Editing = { mode: "add" } | { mode: "edit"; key: string };

const blank = (): Draft => ({ key: "", kind: "service", name: "", note: "" });

function ExternalForm({
  mode,
  initial,
  error,
  onSubmit,
  onCancel,
}: {
  mode: Editing["mode"];
  initial: Draft;
  error: string | null;
  onSubmit: (draft: Draft) => Promise<void>;
  onCancel: () => void;
}) {
  const ids = useId();
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const set = (change: Partial<Draft>) => setDraft((current) => ({ ...current, ...change }));
  return (
    <form
      aria-label={mode === "add" ? "Add an External" : `Edit ${initial.name}`}
      data-external-form={mode}
      className="space-y-3 rounded-lg border border-border bg-card p-4"
      onSubmit={async (event) => {
        event.preventDefault();
        setSaving(true);
        await onSubmit(draft);
        setSaving(false);
      }}
    >
      <div>
        <label htmlFor={`${ids}-key`} className={LABEL}>
          Key
        </label>
        {mode === "add" ? (
          <input
            id={`${ids}-key`}
            value={draft.key}
            onChange={(event) => set({ key: event.target.value })}
            maxLength={MAX_EXTERNAL_KEY_CHARS}
            autoComplete="off"
            spellCheck={false}
            placeholder="n8n:order-sync"
            aria-describedby={`${ids}-key-help`}
            className={`${FIELD} mt-1 font-mono`}
          />
        ) : (
          <input
            id={`${ids}-key`}
            value={draft.key}
            readOnly
            aria-describedby={`${ids}-key-help`}
            className={`${FIELD} mt-1 bg-muted/40 font-mono text-muted-foreground`}
          />
        )}
        <p id={`${ids}-key-help`} className="mt-1 text-xs text-muted-foreground">
          {mode === "add"
            ? `${EXTERNAL_KEY_RULE} It is unique in this Workspace and never changes.`
            : "The key never changes: a link to this External names it. Remove the External to give it another."}
        </p>
      </div>
      <div>
        <label htmlFor={`${ids}-kind`} className={LABEL}>
          Kind
        </label>
        <select
          id={`${ids}-kind`}
          value={draft.kind}
          onChange={(event) => set({ kind: event.target.value as ExternalKind })}
          className={`${FIELD} mt-1`}
        >
          {EXTERNAL_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {EXTERNAL_KIND_LABELS[kind]}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label htmlFor={`${ids}-name`} className={LABEL}>
          Name
        </label>
        <input
          id={`${ids}-name`}
          value={draft.name}
          onChange={(event) => set({ name: event.target.value })}
          maxLength={MAX_EXTERNAL_NAME_CHARS}
          placeholder="Order sync workflow"
          className={`${FIELD} mt-1`}
        />
      </div>
      <div>
        <label htmlFor={`${ids}-note`} className={LABEL}>
          Note
        </label>
        <textarea
          id={`${ids}-note`}
          value={draft.note}
          onChange={(event) => set({ note: event.target.value })}
          maxLength={MAX_EXTERNAL_NOTE_CHARS}
          rows={3}
          placeholder="What it does, that the members' code does not say."
          className={`${FIELD} mt-1`}
        />
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={saving || draft.key.trim() === "" || draft.name.trim() === ""}>
          {mode === "add" ? "Add External" : "Save External"}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** The Connections that a removal of the External `external` takes with it, named before it is confirmed. */
export function GoingWith({ external, connections }: { external: string; connections: readonly WorkspaceConnection[] }) {
  const going = connections.filter(
    ({ connection: { from, to } }) =>
      (from.kind === "external" && from.key === external) || (to.kind === "external" && to.key === external),
  );
  if (going.length === 0) return <p className="mt-1 text-xs text-muted-foreground">No Connection reaches it.</p>;
  return (
    <div className="mt-2 text-xs" data-removed-with>
      <p className="font-medium">
        {going.length === 1 ? "This Connection is removed with it:" : `These ${going.length} Connections are removed with it:`}
      </p>
      <ul className="mt-1 list-disc space-y-0.5 pl-5">
        {going.map((connection) => (
          <li key={connection.connection.connectionId}>{connectionSentence(connection)}</li>
        ))}
      </ul>
    </div>
  );
}

export function ExternalEntry({ external }: { external: External }) {
  return (
    <div className="min-w-0">
      <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="text-sm font-semibold">{external.name}</span>
        <span className="rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground">
          {EXTERNAL_KIND_LABELS[external.kind]}
        </span>
        <code className="break-all font-mono text-xs text-muted-foreground">{external.key}</code>
        {external.unverified && <span className={MARK_CHIP}>not verified</span>}
      </p>
      {external.note && <p className="mt-1 whitespace-pre-line text-sm text-muted-foreground">{external.note}</p>}
    </div>
  );
}

/**
 * The **External**s of a **Workspace**, where a person adds, edits and
 * removes them. They are kept in `workspace-map.json` at the Workspace's save
 * location, and each write names the revision of the file it was built on, so
 * a change made elsewhere meanwhile is refused rather than overwritten. A file
 * that cannot be used is reported and nothing here writes to it.
 *
 * Removing an External removes every Connection to and from it with it: the
 * confirmation names each one first, and the revision guard refuses the
 * removal if one was added since, so none goes unseen.
 */
export function WorkspaceExternals({
  workspaceId,
  state,
  connections = [],
}: {
  workspaceId: string;
  state: WorkspaceMapState;
  /** Every Connection as the map reads it, so a removal can name the ones that go with it. */
  connections?: readonly WorkspaceConnection[];
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const ids = useId();
  // What the last write left, ahead of the refresh that redraws the map.
  const [held, setHeld] = useState(state.status === "ok" ? { externals: state.externals, revision: state.revision } : null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const settle = (result: ActionResult<WorkspaceMapWritten>, what: string): boolean => {
    if (!result.ok) {
      setError(describeFailure(result, what));
      return false;
    }
    setHeld(result.data);
    setError(null);
    startTransition(() => router.refresh());
    return true;
  };

  const open = (next: Editing | null) => {
    setError(null);
    setRemoving(null);
    setEditing(next);
  };

  return (
    <section aria-labelledby={`${ids}-title`} data-externals-editor className="mt-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
        <h2 id={`${ids}-title`} className="flex items-center gap-1.5 text-sm font-semibold">
          <Blocks className="size-3.5" aria-hidden />
          Externals
        </h2>
        {held && editing?.mode !== "add" && (
          <Button variant="outline" size="sm" onClick={() => open({ mode: "add" })}>
            <Plus aria-hidden />
            Add External
          </Button>
        )}
      </div>
      <p className="mt-1 max-w-2xl text-xs leading-5 text-muted-foreground">
        Systems outside every member that their code works with: a service, a workflow, a queue, a scheduler or a
        third-party API. Each is drawn on the map as its own box, outside every member, and saved in this
        Workspace&rsquo;s <code className="font-mono">workspace-map.json</code>.
      </p>

      {state.status === "no-location" && <p className="mt-3 text-sm text-muted-foreground">{state.message}</p>}

      {state.status === "unavailable" && (
        <div
          data-externals-problem
          className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-50"
        >
          <p className="flex items-center gap-2 text-sm font-semibold">
            <TriangleAlert className="size-4 shrink-0" aria-hidden />
            workspace-map.json cannot be used
          </p>
          <p className="mt-2 break-words text-sm">{state.message}</p>
          <p className="mt-2 text-xs">
            Nothing in it was changed, and no External can be added or changed until it is repaired or replaced.
          </p>
        </div>
      )}

      {held && (
        <>
          {held.externals.length > 0 ? (
            <ul aria-label="Every External" className="mt-3 space-y-2" data-externals>
              {held.externals.map((external, index) => (
                <li
                  key={external.key}
                  id={externalAnchor(index)}
                  tabIndex={-1}
                  data-external={external.key}
                  className="scroll-mt-4 rounded-lg border border-border p-3 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {editing?.mode === "edit" && editing.key === external.key ? (
                    <ExternalForm
                      mode="edit"
                      initial={{ key: external.key, kind: external.kind, name: external.name, note: external.note }}
                      error={error}
                      onCancel={() => open(null)}
                      onSubmit={async ({ kind, name, note }) => {
                        if (settle(await editExternal(workspaceId, held.revision, external.key, { kind, name, note }), "Could not save the External")) {
                          setEditing(null);
                        }
                      }}
                    />
                  ) : (
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <ExternalEntry external={external} />
                      <div className="flex shrink-0 gap-1.5">
                        <Button
                          variant="outline"
                          size="xs"
                          aria-label={`Edit ${external.name}`}
                          onClick={() => open({ mode: "edit", key: external.key })}
                        >
                          <Pencil aria-hidden />
                          Edit
                        </Button>
                        <Button
                          variant="outline"
                          size="xs"
                          aria-label={`Remove ${external.name}`}
                          onClick={() => {
                            open(null);
                            setRemoving(external.key);
                          }}
                        >
                          <Trash2 aria-hidden />
                          Remove
                        </Button>
                      </div>
                    </div>
                  )}
                  {removing === external.key && (
                    <div role="alertdialog" aria-labelledby={`${ids}-remove-${index}`} className="mt-3 rounded-md border border-border bg-card p-3">
                      <p id={`${ids}-remove-${index}`} className="text-sm font-medium">
                        Remove the External &ldquo;{external.name}&rdquo;?
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        It is taken off the map and out of workspace-map.json. No member&rsquo;s code or wiki is touched.
                      </p>
                      <GoingWith external={external.key} connections={connections} />
                      {error && (
                        <p role="alert" className="mt-2 text-xs text-destructive">
                          {error}
                        </p>
                      )}
                      <div className="mt-2 flex gap-2">
                        <Button
                          variant="destructive"
                          size="sm"
                          onClick={async () => {
                            if (settle(await removeExternal(workspaceId, held.revision, external.key), "Could not remove the External")) {
                              setRemoving(null);
                            }
                          }}
                        >
                          Remove External
                        </Button>
                        <Button variant="outline" size="sm" onClick={() => open(null)}>
                          Cancel
                        </Button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            editing?.mode !== "add" && (
              <p className="mt-3 text-sm text-muted-foreground" data-no-externals>
                No External yet. Add one before a Connection can reach it.
              </p>
            )
          )}
          {editing?.mode === "add" && (
            <div className="mt-3">
              <ExternalForm
                mode="add"
                initial={blank()}
                error={error}
                onCancel={() => open(null)}
                onSubmit={async (draft) => {
                  if (settle(await addExternal(workspaceId, held.revision, draft), "Could not add the External")) {
                    setEditing(null);
                  }
                }}
              />
            </div>
          )}
        </>
      )}
    </section>
  );
}
