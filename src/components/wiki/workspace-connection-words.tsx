import { referenceDisplayLabel } from "@/lib/wiki/page/schema";
import { workspaceMapWikiUrl } from "@/lib/wiki/workspace/map-url";
import { CONNECTION_VERB_WORDS } from "@/lib/wiki/workspace/workspace-map-file";
import type { ConnectionEndView, WorkspaceConnection } from "@/lib/wiki/workspace/workspace-map";
import { Link } from "@/components/wiki/project-link";
import { LINK } from "@/components/wiki/feature-map/feature-detail";

/**
 * How a **Connection** reads, in one place for the map, the panels beside it
 * and the editor under it: "<from> <verb> <to>.", a Feature named with its
 * member, an External by its name, and an end the map cannot find by what
 * the file names it with the reason.
 */

const CHIP =
  "ml-1.5 rounded border border-amber-600/50 px-1 text-[11px] font-medium text-amber-800 dark:border-amber-400/50 dark:text-amber-300";

function endWords(end: ConnectionEndView): string {
  if (end.kind === "feature") return `${end.feature.name} in ${end.feature.memberName}`;
  return end.kind === "external" ? end.name : end.label;
}

/** A Connection as a screen reader hears it, and as its arrow says it: "<A> triggers <B>." */
export function connectionSentence({ connection, from, to }: WorkspaceConnection): string {
  const sentence = `${endWords(from)} ${CONNECTION_VERB_WORDS[connection.verb]} ${endWords(to)}.`;
  return connection.unverified ? `${sentence} Not verified.` : sentence;
}

/** One end in a sentence: a link that selects it on the map, or the gap it is. */
function End({ workspace, end }: { workspace: string; end: ConnectionEndView }) {
  if (end.kind === "gap") {
    return (
      <>
        <span className="font-medium">{end.label}</span> <span className="text-muted-foreground">({end.reason})</span>
      </>
    );
  }
  const href =
    end.kind === "feature"
      ? workspaceMapWikiUrl(workspace, { member: end.feature.projectId, feature: end.feature.featureId })
      : workspaceMapWikiUrl(workspace, { external: end.key });
  return (
    <>
      <Link href={href} scroll={false} className={LINK}>
        {end.kind === "feature" ? end.feature.name : end.name}
      </Link>
      {end.kind === "feature" && <span className="text-muted-foreground"> in {end.feature.memberName}</span>}
    </>
  );
}

/** Where a Connection's evidence is, each citation with its member and the commit it was captured at. */
export function ConnectionEvidenceList({
  connection,
  memberNames,
}: {
  connection: WorkspaceConnection["connection"];
  /** Each member's name by Project id; a citation whose member is not here says so. */
  memberNames: ReadonlyMap<string, string>;
}) {
  if (connection.evidence.length === 0) {
    return <p className="mt-0.5 pl-4 text-xs text-muted-foreground">No code cited: the note is all there is.</p>;
  }
  return (
    <ul className="mt-0.5 space-y-0.5 pl-4 text-xs text-muted-foreground" data-connection-evidence>
      {connection.evidence.map(({ projectId, reference, capture }, index) => (
        <li key={index}>
          {memberNames.get(projectId) ?? (
            <span title={projectId}>a member not registered here</span>
          )}
          : <code className="break-all font-mono">{referenceDisplayLabel(reference)}</code>
          {capture.state === "captured" ? (
            <span> · captured at {capture.snapshot.commit}</span>
          ) : (
            <span className={CHIP}>not captured</span>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * A Connection as a reader reads it: the sentence, its ends linked, its
 * mark when it was written unverified, its note, and with `memberNames`
 * its evidence.
 */
export function ConnectionWords({
  workspace,
  connection,
  memberNames,
}: {
  workspace: string;
  connection: WorkspaceConnection;
  memberNames?: ReadonlyMap<string, string>;
}) {
  const { from, to } = connection;
  const { verb, note, unverified } = connection.connection;
  return (
    <>
      <End workspace={workspace} end={from} /> {CONNECTION_VERB_WORDS[verb]} <End workspace={workspace} end={to} />.
      {unverified && <span className={CHIP}>not verified</span>}
      {note && <p className="mt-0.5 whitespace-pre-line pl-4 text-xs text-foreground/80">{note}</p>}
      {memberNames && <ConnectionEvidenceList connection={connection.connection} memberNames={memberNames} />}
    </>
  );
}
