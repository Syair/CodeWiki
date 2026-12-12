import { redirect } from "next/navigation";
import { AskCitationRefused } from "@/components/wiki/ask-citation-refused";
import { resolveWorkspaceAskCitation } from "@/lib/wiki/ask/workspace-ask-members";
import type { PageSearchParams } from "@/lib/wiki/page/page-url";
import { readWorkspaceAskCitation, workspaceUrl } from "@/lib/wiki/workspace/workspace-url";
import { workspaceEntry, type WorkspaceParams } from "./scope";

export type CitationRequest = { params: WorkspaceParams; searchParams: Promise<PageSearchParams> };

/** Ask and Impact open only canonical Pages and Features. Search has its own return query and target set. */
export async function openCitation(section: "ask" | "impact", { params, searchParams }: CitationRequest) {
  const { entry } = await workspaceEntry((await params).workspaceId);
  if (!entry) return null;
  const citation = readWorkspaceAskCitation(await searchParams);
  const refusal = (reason: string) => (
    <AskCitationRefused
      title={section === "impact" ? "This linked Feature or Page is not opened" : undefined}
      reason={reason}
      back={{ href: workspaceUrl(entry.id, section), label: section === "ask" ? "Back to Ask" : "Back to Impact" }}
    />
  );
  if (!entry.workspace) return refusal("This Workspace's save location cannot be read, so its projects are not known.");
  if (!citation) return refusal("This link names no cited Page.");
  const result = await resolveWorkspaceAskCitation(entry.workspace.id, citation);
  if (result.kind === "open") redirect(result.url);
  return refusal(result.reason);
}
