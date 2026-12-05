"use client";

import { useId, useMemo, useState, useTransition } from "react";
import { Cable, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { describeFailure, type ActionResult } from "@/lib/http/action-result";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import {
  addConnection,
  editConnection,
  removeConnection,
  reverifyConnection,
  type ConnectionFields,
  type WorkspaceMapWritten,
} from "@/lib/wiki/workspace/workspace-client";
import {
  CONNECTION_VERB_WORDS,
  CONNECTION_VERBS,
  connectionEndsProblem,
  MAX_CONNECTION_EVIDENCE,
  MAX_CONNECTION_NOTE_CHARS,
  type Connection,
  type ConnectionEnd,
  type ConnectionVerb,
  type External,
} from "@/lib/wiki/workspace/workspace-map-file";
// Types only: the file and the members' maps are read on the server.
import type { WorkspaceConnection } from "@/lib/wiki/workspace/workspace-map";
import type { WorkspaceMapState } from "@/lib/wiki/workspace/workspace-map-store";
import { useRouter } from "@/components/wiki/project-link";
import { connectionSentence, ConnectionWords } from "@/components/wiki/workspace-connection-words";

const FIELD =
  "w-full rounded-md border border-border bg-background px-3 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring";
const LABEL = "block text-xs font-medium";

/** A Feature a Connection can start or end at: one of a member on the map. */
export type FeatureChoice = { projectId: string; featureId: string; name: string; memberName: string };
/** A member whose code a citation can point into. */
export type MemberChoice = { projectId: string; name: string };

type CitationDraft = { projectId: string; path: string; unit: string };
type Draft = { from: string; to: string; verb: ConnectionVerb; note: string; evidence: CitationDraft[] };
type Editing = { mode: "add" } | { mode: "edit"; connectionId: string };

/*
 * An end as a <select> value: `x|<key>` for an External, `f|<project id>|<feature id>`
 * for a Feature. A key holds no `|`, and an id is 26 letters and digits.
 */
const externalValue = (key: string) => `x|${key}`;
const featureValue = (projectId: string, featureId: string) => `f|${projectId}|${featureId}`;

function endValue(end: ConnectionEnd): string {
  return end.kind === "external" ? externalValue(end.key) : featureValue(end.projectId, end.featureId);
}

/** The end a <select> value names; the server holds it to the file's rules. */
function endOf(value: string): ConnectionEnd | null {
  const [kind, first, second] = value.split("|");
  if (kind === "x" && first) return { kind: "external", key: first };
  if (kind === "f" && first && second) {
    return { kind: "feature", projectId: first, featureId: second } as ConnectionEnd;
  }
  return null;
}

/** "L<start>-<end>" cites a line range, any other word a symbol, nothing the whole file: as a citation unit spells it. */
function referenceOf({ path, unit }: CitationDraft): ReferenceAnchor {
  const text = unit.trim();
  const lines = /^L(\d+)-(\d+)$/.exec(text);
  if (lines) return { kind: "lines", path: path.trim(), lines: [Number(lines[1]), Number(lines[2])] };
  return text === "" ? { kind: "file", path: path.trim() } : { kind: "symbol", path: path.trim(), symbol: text };
}

function unitOf(reference: ReferenceAnchor): string {
  if (reference.kind === "symbol") return reference.symbol;
  return reference.kind === "lines" ? `L${reference.lines[0]}-${reference.lines[1]}` : "";
}

function draftOf(connection: Connection): Draft {
  return {
    from: endValue(connection.from),
    to: endValue(connection.to),
    verb: connection.verb,
    note: connection.note,
    evidence: connection.evidence.map(({ projectId, reference }) => ({ projectId, path: reference.path, unit: unitOf(reference) })),
  };
}

function EndSelect({
  id,
  value,
  onChange,
  features,
  externals,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  features: readonly FeatureChoice[];
  externals: readonly External[];
}) {
  const members = [...new Set(features.map((feature) => feature.memberName))];
  return (
    <select id={id} value={value} onChange={(event) => onChange(event.target.value)} className={`${FIELD} mt-1`}>
      <option value="">Pick a Feature or an External</option>
      {externals.length > 0 && (
        <optgroup label="Externals">
          {externals.map((external) => (
            <option key={external.key} value={externalValue(external.key)}>
              {external.name} ({external.key})
            </option>
          ))}
        </optgroup>
      )}
      {members.map((member) => (
        <optgroup key={member} label={`Features of ${member}`}>
          {features
            .filter((feature) => feature.memberName === member)
            .map((feature) => (
              <option key={`${feature.projectId}/${feature.featureId}`} value={featureValue(feature.projectId, feature.featureId)}>
                {feature.name}
              </option>
            ))}
        </optgroup>
      ))}
    </select>
  );
}

function ConnectionForm({
  mode,
  initial,
  error,
  features,
  externals,
  members,
  onSubmit,
  onCancel,
}: {
  mode: Editing["mode"];
  initial: Draft;
  error: string | null;
  features: readonly FeatureChoice[];
  externals: readonly External[];
  members: readonly MemberChoice[];
  onSubmit: (fields: ConnectionFields) => Promise<void>;
  onCancel: () => void;
}) {
  const ids = useId();
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const set = (change: Partial<Draft>) => setDraft((current) => ({ ...current, ...change }));
  const setCitation = (index: number, change: Partial<CitationDraft>) =>
    set({ evidence: draft.evidence.map((citation, at) => (at === index ? { ...citation, ...change } : citation)) });

  const [from, to] = [endOf(draft.from), endOf(draft.to)];
  const rule = from && to ? connectionEndsProblem(from, to) : null;
  const name = (value: string) => {
    const end = endOf(value);
    if (!end) return "…";
    if (end.kind === "external") return externals.find((external) => external.key === end.key)?.name ?? end.key;
    const feature = features.find((each) => each.projectId === end.projectId && each.featureId === end.featureId);
    return feature ? `${feature.name} in ${feature.memberName}` : end.featureId;
  };
  const incomplete = draft.evidence.some((citation) => citation.projectId === "" || citation.path.trim() === "");

  return (
    <form
      aria-label={mode === "add" ? "Add a Connection" : "Edit the Connection"}
      data-connection-form={mode}
      className="space-y-3 rounded-lg border border-border bg-card p-4"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!from || !to) return;
        setSaving(true);
        await onSubmit({
          from,
          to,
          verb: draft.verb,
          note: draft.note,
          evidence: draft.evidence.map((citation) => ({ projectId: citation.projectId, reference: referenceOf(citation) })),
        });
        setSaving(false);
      }}
    >
      <div className="grid gap-3 sm:grid-cols-[1fr_auto_1fr]">
        <div className="min-w-0">
          <label htmlFor={`${ids}-from`} className={LABEL}>
            From
          </label>
          <EndSelect id={`${ids}-from`} value={draft.from} onChange={(from) => set({ from })} features={features} externals={externals} />
        </div>
        <div>
          <label htmlFor={`${ids}-verb`} className={LABEL}>
            Verb
          </label>
          <select
            id={`${ids}-verb`}
            value={draft.verb}
            onChange={(event) => set({ verb: event.target.value as ConnectionVerb })}
            className={`${FIELD} mt-1`}
          >
            {CONNECTION_VERBS.map((verb) => (
              <option key={verb} value={verb}>
                {CONNECTION_VERB_WORDS[verb]}
              </option>
            ))}
          </select>
        </div>
        <div className="min-w-0">
          <label htmlFor={`${ids}-to`} className={LABEL}>
            To
          </label>
          <EndSelect id={`${ids}-to`} value={draft.to} onChange={(to) => set({ to })} features={features} externals={externals} />
        </div>
      </div>
      <p className="text-sm" data-connection-preview>
        <span className="text-muted-foreground">Reads: </span>
        {name(draft.from)} {CONNECTION_VERB_WORDS[draft.verb]} {name(draft.to)}.
      </p>
      {rule && (
        <p className="text-xs text-amber-800 dark:text-amber-300" data-connection-rule>
          {rule}
        </p>
      )}
      <div>
        <label htmlFor={`${ids}-note`} className={LABEL}>
          Note
        </label>
        <textarea
          id={`${ids}-note`}
          value={draft.note}
          onChange={(event) => set({ note: event.target.value })}
          maxLength={MAX_CONNECTION_NOTE_CHARS}
          rows={2}
          placeholder="What happens, that the code does not spell out: the webhook, the queue, the schedule."
          className={`${FIELD} mt-1`}
        />
      </div>
      <fieldset className="space-y-2">
        <legend className={LABEL}>Evidence</legend>
        <p className="text-xs text-muted-foreground">
          Where a member&rsquo;s code makes the link: its path, and a symbol or a line range (L12-30) when it is less than
          the file. Each is captured against that member&rsquo;s checkout when you save, and refused if it does not
          resolve. A Connection with no code to cite may have none.
        </p>
        {draft.evidence.map((citation, index) => (
          <div key={index} className="grid gap-2 sm:grid-cols-[minmax(0,10rem)_1fr_minmax(0,12rem)_auto] sm:items-end" data-citation={index}>
            <div>
              <label htmlFor={`${ids}-member-${index}`} className={LABEL}>
                Member
              </label>
              <select
                id={`${ids}-member-${index}`}
                value={citation.projectId}
                onChange={(event) => setCitation(index, { projectId: event.target.value })}
                className={`${FIELD} mt-1`}
              >
                <option value="">Pick a member</option>
                {members.map((member) => (
                  <option key={member.projectId} value={member.projectId}>
                    {member.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="min-w-0">
              <label htmlFor={`${ids}-path-${index}`} className={LABEL}>
                Path
              </label>
              <input
                id={`${ids}-path-${index}`}
                value={citation.path}
                onChange={(event) => setCitation(index, { path: event.target.value })}
                spellCheck={false}
                autoComplete="off"
                placeholder="src/checkout/publish.ts"
                className={`${FIELD} mt-1 font-mono`}
              />
            </div>
            <div className="min-w-0">
              <label htmlFor={`${ids}-unit-${index}`} className={LABEL}>
                Symbol or lines
              </label>
              <input
                id={`${ids}-unit-${index}`}
                value={citation.unit}
                onChange={(event) => setCitation(index, { unit: event.target.value })}
                spellCheck={false}
                autoComplete="off"
                placeholder="publishOrder"
                className={`${FIELD} mt-1 font-mono`}
              />
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`Remove citation ${index + 1}`}
              onClick={() => set({ evidence: draft.evidence.filter((_, at) => at !== index) })}
            >
              <X aria-hidden />
            </Button>
          </div>
        ))}
        {draft.evidence.length < MAX_CONNECTION_EVIDENCE && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={members.length === 0}
            onClick={() => set({ evidence: [...draft.evidence, { projectId: members[0]?.projectId ?? "", path: "", unit: "" }] })}
          >
            <Plus aria-hidden />
            Cite code
          </Button>
        )}
      </fieldset>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={saving || !from || !to || rule !== null || incomplete}>
          {mode === "add" ? "Add Connection" : "Save Connection"}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

const BLANK: Draft = { from: "", to: "", verb: "triggers", note: "", evidence: [] };

/**
 * Whether capturing the citations again can settle a Connection: some code
 * it cites changed, or a citation was never captured, and every citation
 * still resolves in a checkout this machine reads. A Broken citation would be
 * refused, and a gap cannot be captured here.
 */
function canReverify(connection: WorkspaceConnection): boolean {
  const evidence = connection.verdict?.evidence ?? [];
  return (
    evidence.some(({ status }) => status === "stale" || status === "uncaptured") &&
    !evidence.some(({ status }) => status === "broken" || status === "gap")
  );
}

/**
 * Re-verify: capture a Connection's citations again, through the write that
 * edits it, built on the revision of the file the person read. Its ends are
 * checked again too, and a citation that no longer resolves is refused by
 * name. Offered only where it can settle the Connection ({@link canReverify}).
 */
export function ReverifyConnection({
  workspaceId,
  revision,
  connection,
  onWritten,
}: {
  workspaceId: string;
  revision: string;
  connection: WorkspaceConnection;
  /** The revision a write left, for an editor that writes again before the refresh lands. */
  onWritten?: (written: WorkspaceMapWritten) => void;
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!canReverify(connection)) return null;
  const sentence = connectionSentence(connection);
  return (
    <span className="inline-flex flex-col items-start gap-1" data-reverify={connection.connection.connectionId}>
      <Button
        variant="outline"
        size="xs"
        disabled={saving}
        aria-label={`Re-verify: ${sentence}`}
        title="Capture its citations again against the members' checkouts as they are now"
        onClick={async () => {
          setSaving(true);
          const result = await reverifyConnection(workspaceId, revision, connection.connection.connectionId);
          setSaving(false);
          if (!result.ok) {
            setError(describeFailure(result, "Could not re-verify the Connection"));
            return;
          }
          setError(null);
          onWritten?.(result.data);
          startTransition(() => router.refresh());
        }}
      >
        <RefreshCw aria-hidden />
        Re-verify
      </Button>
      {error && (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      )}
    </span>
  );
}

/**
 * The **Connection**s of a **Workspace**, where a person adds, edits and
 * removes them. Each is kept in `workspace-map.json` at the Workspace's save
 * location, and each write names the revision of the file it was built on,
 * so a change made elsewhere meanwhile is refused rather than overwritten.
 * The server checks both ends and captures the evidence on every write; a
 * refusal names what did not hold. A file that cannot be used is reported
 * with the Externals, and nothing here writes to it.
 */
export function WorkspaceConnections({
  workspaceId,
  state,
  connections,
  features,
  members,
}: {
  workspaceId: string;
  state: WorkspaceMapState;
  /** Every Connection as the map finds its ends now, in the file's order. */
  connections: readonly WorkspaceConnection[];
  features: readonly FeatureChoice[];
  members: readonly MemberChoice[];
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const ids = useId();
  // The revision the last write left, ahead of the refresh that hands down the file as it is now.
  const [revision, setRevision] = useState(state.status === "ok" ? state.revision : null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const memberNames = useMemo(() => new Map(members.map((member) => [member.projectId, member.name])), [members]);

  if (state.status !== "ok" || revision === null) return null;
  const externals = state.externals;

  const settle = (result: ActionResult<WorkspaceMapWritten>, what: string): boolean => {
    if (!result.ok) {
      setError(describeFailure(result, what));
      return false;
    }
    setRevision(result.data.revision);
    setError(null);
    startTransition(() => router.refresh());
    return true;
  };

  const open = (next: Editing | null) => {
    setError(null);
    setRemoving(null);
    setEditing(next);
  };

  const formProps = { features, externals, members, error, onCancel: () => open(null) };

  return (
    <section aria-labelledby={`${ids}-title`} data-connections-editor className="mt-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
        <h2 id={`${ids}-title`} className="flex items-center gap-1.5 text-sm font-semibold">
          <Cable className="size-3.5" aria-hidden />
          Connections
        </h2>
        {editing?.mode !== "add" && (
          <Button variant="outline" size="sm" onClick={() => open({ mode: "add" })}>
            <Plus aria-hidden />
            Add Connection
          </Button>
        )}
      </div>
      <p className="mt-1 max-w-2xl text-xs leading-5 text-muted-foreground">
        What the system does between members and Externals that no hand-over or API call shows: a webhook, a queue, a
        cron job, a workflow in another system. Each is an arrow on the map labelled with its verb, from a Feature or an
        External to another, with an External at one end or Features of two members. It is not a hand-over, which is
        what the user does next. Its evidence is checked against each member&rsquo;s checkout every time the map is
        read: when code it cites changed, re-verify it to capture its citations again.
      </p>

      {connections.length > 0 ? (
        <ul aria-label="Every Connection" className="mt-3 space-y-2" data-connections>
          {connections.map((connection, index) => {
            const { connectionId } = connection.connection;
            const sentence = connectionSentence(connection);
            return (
              <li key={connectionId} data-connection={connectionId} className="rounded-lg border border-border p-3">
                {editing?.mode === "edit" && editing.connectionId === connectionId ? (
                  <ConnectionForm
                    mode="edit"
                    initial={draftOf(connection.connection)}
                    {...formProps}
                    onSubmit={async (fields) => {
                      if (settle(await editConnection(workspaceId, revision, connectionId, fields), "Could not save the Connection")) {
                        setEditing(null);
                      }
                    }}
                  />
                ) : (
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 text-sm">
                      <ConnectionWords workspace={workspaceId} connection={connection} memberNames={memberNames} />
                    </div>
                    <div className="flex shrink-0 items-start gap-1.5">
                      <ReverifyConnection
                        workspaceId={workspaceId}
                        revision={revision}
                        connection={connection}
                        onWritten={(written) => setRevision(written.revision)}
                      />
                      <Button variant="outline" size="xs" aria-label={`Edit: ${sentence}`} onClick={() => open({ mode: "edit", connectionId })}>
                        <Pencil aria-hidden />
                        Edit
                      </Button>
                      <Button
                        variant="outline"
                        size="xs"
                        aria-label={`Remove: ${sentence}`}
                        onClick={() => {
                          open(null);
                          setRemoving(connectionId);
                        }}
                      >
                        <Trash2 aria-hidden />
                        Remove
                      </Button>
                    </div>
                  </div>
                )}
                {removing === connectionId && (
                  <div role="alertdialog" aria-labelledby={`${ids}-remove-${index}`} className="mt-3 rounded-md border border-border bg-card p-3">
                    <p id={`${ids}-remove-${index}`} className="text-sm font-medium">
                      Remove the Connection &ldquo;{sentence}&rdquo;?
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      It is taken off the map and out of workspace-map.json. No member&rsquo;s code or wiki is touched.
                    </p>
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
                          if (settle(await removeConnection(workspaceId, revision, connectionId), "Could not remove the Connection")) {
                            setRemoving(null);
                          }
                        }}
                      >
                        Remove Connection
                      </Button>
                      <Button variant="outline" size="sm" onClick={() => open(null)}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        editing?.mode !== "add" && (
          <p className="mt-3 text-sm text-muted-foreground" data-no-connections>
            No Connection yet.
          </p>
        )
      )}
      {editing?.mode === "add" && (
        <div className="mt-3">
          <ConnectionForm
            mode="add"
            initial={BLANK}
            {...formProps}
            onSubmit={async (fields) => {
              if (settle(await addConnection(workspaceId, revision, fields), "Could not add the Connection")) {
                setEditing(null);
              }
            }}
          />
        </div>
      )}
    </section>
  );
}
