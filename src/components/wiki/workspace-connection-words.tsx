import { referenceDisplayLabel } from "@/lib/wiki/page/schema";
import { workspaceMapUrl } from "@/lib/wiki/workspace/workspace-url";
import { isDrifted, type CitationStatus, type ConnectionVerdict } from "@/lib/wiki/workspace/connection-drift-model";
import { CONNECTION_VERB_WORDS } from "@/lib/wiki/workspace/workspace-map-file";
import type { ConnectionEndView, WorkspaceConnection } from "@/lib/wiki/workspace/workspace-map";
import { Link } from "@/components/wiki/project-link";
import { LINK } from "@/components/wiki/feature-map/feature-detail";
import { STATE_BADGE } from "@/components/wiki/vocab";

/**
 * How a **Connection** reads, in one place for the map, the panels beside it
 * and the editor under it: "<from> <verb> <to>.", a Feature named with its
 * member, an External by its name, and an end the map cannot find by what
 * the file names it with the reason. Its evidence reads as Map evidence
 * does, Fresh, Stale, Broken, Unknown or not captured, and a citation this
 * machine cannot check is "not checked", never Drift.
 */

/** An amber mark: an entry nobody has verified, a citation nobody has captured. */
export const MARK_CHIP =
  "ml-1.5 rounded border border-amber-600/50 px-1 text-[11px] font-medium text-amber-800 dark:border-amber-400/50 dark:text-amber-300";

/** The word of each citation's state, as Map evidence says it on a Feature. */
const CITATION_WORD: Record<CitationStatus, string> = {
  fresh: "Fresh",
  stale: "Stale",
  broken: "Broken",
  unknown: "Unknown",
  uncaptured: "Not captured",
  gap: "Not checked",
};

const CITATION_BADGE: Record<CitationStatus, string> = {
  ...STATE_BADGE,
  uncaptured: "bg-muted text-muted-foreground",
  gap: "bg-muted text-muted-foreground",
};

/** What a drifted Connection's mark says, to the eye and to a screen reader. */
const DRIFT_WORDS = {
  stale: { mark: "Stale evidence", sentence: "Its evidence is Stale: cited code changed since it was captured." },
  broken: { mark: "Broken evidence", sentence: "Its evidence is Broken: cited code no longer resolves." },
} as const;

function endWords(end: ConnectionEndView): string {
  if (end.kind === "feature") return `${end.feature.name} in ${end.feature.memberName}`;
  return end.kind === "external" ? end.name : end.label;
}

/** A Connection as a screen reader hears it, and as its arrow says it: "<A> triggers <B>." */
export function connectionSentence({ connection, from, to, verdict }: WorkspaceConnection): string {
  const words = [`${endWords(from)} ${CONNECTION_VERB_WORDS[connection.verb]} ${endWords(to)}.`];
  if (connection.unverified) words.push("Not verified.");
  if (verdict?.state === "stale" || verdict?.state === "broken") words.push(DRIFT_WORDS[verdict.state].sentence);
  return words.join(" ");
}

/** One end in a sentence: a link that selects it on the map, or the gap it is. */
function End({ workspace, end }: { workspace: string; end: ConnectionEndView }) {
  if (end.kind === "gap") {
    return (
      <>
        <span className="font-medium">{end.label}</span> <span className="text-muted-foreground">({end.reason.replace(/\.$/, "")})</span>
      </>
    );
  }
  const href =
    end.kind === "feature"
      ? workspaceMapUrl(workspace, { member: end.feature.projectId, feature: end.feature.featureId })
      : workspaceMapUrl(workspace, { external: end.key });
  return (
    <>
      {/* A Feature's or an External's name may be one long unbroken token, wherever the sentence is read. */}
      <Link href={href} scroll={false} className={`${LINK} [overflow-wrap:anywhere]`}>
        {end.kind === "feature" ? end.feature.name : end.name}
      </Link>
      {end.kind === "feature" && <span className="text-muted-foreground"> in {end.feature.memberName}</span>}
    </>
  );
}

function CitationPill({ status, reason }: { status: CitationStatus; reason: string }) {
  return (
    <span
      data-citation-state={status}
      title={reason}
      className={`ml-1.5 rounded px-1.5 py-px text-[11px] font-medium ${CITATION_BADGE[status]}`}
    >
      {CITATION_WORD[status]}
    </span>
  );
}

/**
 * Where a Connection's evidence is, each citation with its member, the
 * commit it was captured at and how it reads now. With `only: "drifted"`,
 * just the citations whose code changed or went away, so a panel names
 * which one did without listing the rest.
 */
export function ConnectionEvidenceList({
  connection,
  verdict,
  memberNames,
  only = "all",
}: {
  connection: WorkspaceConnection["connection"];
  verdict?: ConnectionVerdict;
  /** Each member's name by Project id; a citation whose member is not here says so. */
  memberNames: ReadonlyMap<string, string>;
  only?: "all" | "drifted";
}) {
  const shown = connection.evidence
    .map((entry, index) => ({ ...entry, judged: verdict?.evidence[index] }))
    .filter(({ judged }) => only === "all" || isDrifted(judged?.status));
  if (shown.length === 0) {
    return only === "all" ? <p className="mt-0.5 pl-4 text-xs text-muted-foreground">No code cited: the note is all there is.</p> : null;
  }
  return (
    <ul className="mt-0.5 space-y-0.5 pl-4 text-xs text-muted-foreground" data-connection-evidence={only}>
      {shown.map(({ projectId, reference, capture, judged }, index) => (
        <li key={index} data-cited={referenceDisplayLabel(reference)} data-citation-status={judged?.status}>
          {memberNames.get(projectId) ?? <span title={projectId}>a member not registered here</span>}
          : <code className="break-all font-mono">{referenceDisplayLabel(reference)}</code>
          {capture.state === "captured" && <span> · captured at {capture.snapshot.commit}</span>}
          {judged ? (
            <CitationPill status={judged.status} reason={judged.reason} />
          ) : (
            capture.state === "uncaptured" && <span className={MARK_CHIP}>not captured</span>
          )}
          {judged && judged.status !== "fresh" && <span className="block pl-3 text-muted-foreground">{judged.reason}</span>}
        </li>
      ))}
    </ul>
  );
}

/** A drifted Connection's mark beside its sentence; nothing for any other. */
export function ConnectionDriftMark({ verdict }: { verdict: ConnectionVerdict | undefined }) {
  if (verdict?.state !== "stale" && verdict?.state !== "broken") return null;
  return (
    <span
      data-connection-drift={verdict.state}
      title={DRIFT_WORDS[verdict.state].sentence}
      className={`ml-1.5 rounded px-1.5 py-px text-[11px] font-medium ${STATE_BADGE[verdict.state]}`}
    >
      {DRIFT_WORDS[verdict.state].mark}
    </span>
  );
}

/**
 * A Connection as a reader reads it: the sentence, its ends linked, its
 * mark when it was written unverified or its evidence drifted, its note,
 * and with `memberNames` its evidence: every citation with `evidence: "all"`,
 * else only the ones that drifted.
 */
export function ConnectionWords({
  workspace,
  connection,
  memberNames,
  evidence = "all",
}: {
  workspace: string;
  connection: WorkspaceConnection;
  memberNames?: ReadonlyMap<string, string>;
  evidence?: "all" | "drifted";
}) {
  const { from, to, verdict } = connection;
  const { verb, note, unverified } = connection.connection;
  return (
    <>
      <End workspace={workspace} end={from} /> {CONNECTION_VERB_WORDS[verb]} <End workspace={workspace} end={to} />.
      {unverified && <span className={MARK_CHIP}>not verified</span>}
      <ConnectionDriftMark verdict={verdict} />
      {note && <p className="mt-0.5 whitespace-pre-line pl-4 text-xs text-foreground/80">{note}</p>}
      {verdict?.state === "broken" && (
        <p className="mt-0.5 pl-4 text-xs text-muted-foreground" data-connection-broken-hint>
          Code it cites no longer resolves, so it cannot be captured again: edit the Connection to cite where the code is now.
        </p>
      )}
      {memberNames && (
        <ConnectionEvidenceList
          connection={connection.connection}
          {...(verdict && { verdict })}
          memberNames={memberNames}
          only={evidence}
        />
      )}
    </>
  );
}
