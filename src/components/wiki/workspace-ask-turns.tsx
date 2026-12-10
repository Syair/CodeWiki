"use client";

/**
 * A **Workspace Ask** turn (COD-305), drawn with the shared Ask renderers:
 * the answer, its Pages labelled with the member each came from, and what the
 * turn searched. A member that could not be searched or was never reached is
 * said apart from one that was searched and matched nothing, so a thin answer
 * is never mistaken for an absent one.
 */

import { ChevronRight } from "lucide-react";
import { useState } from "react";
import type {
  WorkspaceAskCoverage,
  WorkspaceAskFailureReason,
  WorkspaceAskGap,
  WorkspaceAskMember,
  WorkspaceAskPage,
  WorkspaceAskResponse,
} from "@/lib/wiki/ask/workspace-contract";
import { AskAnswerBody, AskExchangeFrame, type AskAnswerPage } from "./ask-turns";
import type { WorkspaceAskExchange } from "./ask-store";
import { Link } from "@/components/wiki/project-link";
import { workspaceAskCitationUrl } from "@/lib/wiki/workspace/workspace-url";

const WRAP = "[overflow-wrap:anywhere]";

/** Each gap in the reader's words. */
const GAP_WORDS: Record<WorkspaceAskGap, string> = {
  "not-registered": "not registered on this machine",
  "source-missing": "its checkout is missing",
  "checkout-changed": "its checkout changed",
  "wiki-missing": "it has no wiki",
  "unsafe-wiki": "its wiki directory is not safe to read",
  "project-id-unavailable": "its wiki has no usable Project id",
  "canonical-checkout-unverified": "where its Project id opens could not be checked",
  "ambiguous-checkout": "several checkouts hold its Project id",
  "opens-elsewhere": "its Project id opens another checkout",
  "directory-unreadable": "its wiki could not be listed",
  "directory-limit": "its wiki is larger than one turn lists",
  "page-read-failure": "a Page could not be read",
  "page-without-id": "a Page has no id",
  "ambiguous-page-id": "two Pages share an id",
  "canonical-page-unverified": "a cited Page could not be verified",
  "page-size-limit": "a Page is larger than one turn reads",
  "scan-limit": "the turn's reading budget ran out",
  removed: "it left the Workspace during the turn",
  changed: "its checkout changed during the turn",
};

/** What each failure leaves the reader to do. */
const FAILURE_HINTS: Partial<Record<WorkspaceAskFailureReason, string>> = {
  "unsupported-agent": "Choose an API Agent for the Ask profile, then ask again.",
  "agent-unavailable": "Save an API Agent's key in Model setup, then ask again.",
  "scope-changed": "Ask again: the next turn reads the members as they are now.",
  "scope-unavailable": "Check that each member is registered on this machine, then ask again.",
  "budget-exhausted": "Ask a narrower question, or choose fewer projects.",
};

/**
 * Each member's name by its member id. Two members can hold one Project id,
 * so a Page is named by the member that supplied it, never by its id alone.
 */
export function memberNames(coverage: WorkspaceAskCoverage): Map<string, string> {
  return new Map(coverage.members.map((m) => [m.memberId, m.name] as const));
}

/** Said of a citation whose Project id no longer opens the checkout it was read from. */
export const NOT_THIS_CHECKOUT =
  "Its Project id no longer opens the checkout this answer read, so the Page is not linked: the link would open another checkout.";

/**
 * Whether a cited Page's own address still opens the exact member that
 * supplied it: its owner is a member here whose checkout its Project id opens.
 */
export function opensOwner(page: Pick<WorkspaceAskPage, "memberId" | "projectId">, opens: ReadonlyMap<string, string>): boolean {
  return opens.get(page.memberId) === page.projectId;
}

/**
 * What a citation needs to be followed: its Workspace, and each member id with
 * the Project id that opens its own checkout here as the shell last read it.
 */
export type CitationLinks = { workspaceId: string; opens: ReadonlyMap<string, string> };

/**
 * A cited Page's link: the Workspace's citation step, which opens the Page
 * only while its Project id still opens its owner's checkout; null when the
 * shell already reads that it does not.
 */
export function citationHref(page: WorkspaceAskPage, links: CitationLinks): string | null {
  if (!opensOwner(page, links.opens)) return null;
  return workspaceAskCitationUrl(links.workspaceId, {
    memberId: page.memberId,
    projectId: page.projectId,
    url: page.url,
    checkout: page.checkout,
  });
}

/** A cited Page as a chip, named by its owning member and linked only while it opens that member. */
export function citedPage(
  page: WorkspaceAskPage,
  names: ReadonlyMap<string, string>,
  links: CitationLinks,
): AskAnswerPage {
  const href = citationHref(page, links);
  const linked = href !== null;
  return {
    key: `${page.memberId}:${page.pageId}`,
    title: page.title,
    project: names.get(page.memberId) ?? page.projectId,
    href,
    navigation: "document",
    ...(!linked && { note: NOT_THIS_CHECKOUT }),
  };
}

type Groups = Record<"matched" | "no-matches" | "not-searched" | "unavailable", WorkspaceAskMember[]>;

function group(members: readonly WorkspaceAskMember[]): Groups {
  const groups: Groups = { matched: [], "no-matches": [], "not-searched": [], unavailable: [] };
  for (const member of members) groups[member.search].push(member);
  return groups;
}

/**
 * What a turn searched, member by member. The line says how many members
 * were searched; the list under it keeps matched, no matches, not searched and
 * unavailable apart, each unavailable member with why.
 */
export function AskCoverage({ coverage, defaultOpen = false }: { coverage: WorkspaceAskCoverage; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const groups = group(coverage.members);
  const searched = groups.matched.length + groups["no-matches"].length;
  const total = coverage.members.length;
  const rows: { key: keyof Groups; label: string }[] = [
    { key: "matched", label: "Matched" },
    { key: "no-matches", label: "Searched, no matches" },
    { key: "not-searched", label: "Not searched (the turn ended first)" },
    { key: "unavailable", label: "Unavailable" },
  ];
  return (
    <div className="border-t border-border pt-1.5 text-[11px]" data-ask-coverage>
      <button
        type="button"
        onClick={() => setOpen((was) => !was)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 rounded py-0.5 text-left text-muted-foreground hover:text-foreground"
      >
        <ChevronRight
          className={`size-3 shrink-0 transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`}
        />
        <span>
          Searched {searched} of {total} project{total === 1 ? "" : "s"}
          {groups.unavailable.length > 0 && ` · ${groups.unavailable.length} unavailable`}
          {groups["not-searched"].length > 0 && ` · ${groups["not-searched"].length} not searched`}
          {coverage.partial && " · partial"}
        </span>
      </button>
      {open && (
        <dl className="mt-1 space-y-1">
          {rows.map(({ key, label }) =>
            groups[key].length === 0 ? null : (
              <div key={key}>
                <dt className="text-muted-foreground">{label}</dt>
                <dd>
                  <ul className="ml-3 list-disc">
                    {groups[key].map((member) => (
                      <li key={member.memberId} className={WRAP}>
                        {member.name}
                        {member.gaps.length > 0 && (
                          <span className="text-muted-foreground">
                            {" "}
                            — {member.gaps.map((gap) => GAP_WORDS[gap]).join("; ")}
                          </span>
                        )}
                        {member.truncated && <span className="text-muted-foreground"> — searched in part</span>}
                      </li>
                    ))}
                  </ul>
                </dd>
              </div>
            ),
          )}
          {coverage.discardedReferences > 0 && (
            <div>
              <dt className="text-muted-foreground">Left out</dt>
              <dd className="ml-3">
                {coverage.discardedReferences} citation{coverage.discardedReferences === 1 ? "" : "s"} that could not be
                verified against its Page
              </dd>
            </div>
          )}
        </dl>
      )}
    </div>
  );
}

function ContextLine({ exchange }: { exchange: WorkspaceAskExchange }) {
  if (!exchange.context) return null;
  return (
    <p className={`ml-6 text-right text-[11px] text-muted-foreground ${WRAP}`}>
      Context: {exchange.context.label ?? "a selected project"} — guides the answer, not the projects searched
    </p>
  );
}

function Outcome({
  answer,
  links,
  quotesDefaultOpen,
}: {
  answer: WorkspaceAskResponse;
  links: CitationLinks;
  quotesDefaultOpen: boolean;
}) {
  const coverage = <AskCoverage coverage={answer.coverage} defaultOpen={quotesDefaultOpen} />;
  if (answer.status === "answered") {
    const names = memberNames(answer.coverage);
    return (
      <AskAnswerBody
        text={answer.answer}
        pages={answer.pages.map((page) => citedPage(page, names, links))}
        quotes={answer.quotes.map((quote) => ({
          quote: quote.quote,
          verified: quote.verified,
          pageTitle: quote.page.title,
          project: names.get(quote.page.memberId) ?? quote.page.projectId,
        }))}
        quotesDefaultOpen={quotesDefaultOpen}
      >
        {coverage}
      </AskAnswerBody>
    );
  }
  const hint = answer.status === "failed" ? FAILURE_HINTS[answer.reason] : undefined;
  return (
    <div className="mr-6 space-y-2" data-ask-outcome={answer.status === "failed" ? answer.reason : answer.status}>
      <p
        className={`rounded-lg border px-3 py-1.5 text-xs ${
          answer.status === "failed"
            ? "border-amber-500/40 bg-amber-500/5 text-amber-800 dark:text-amber-300"
            : "border-border bg-muted/40"
        }`}
      >
        {answer.message}
        {hint && <> {hint}</>}
        {answer.status === "failed" && (answer.reason === "unsupported-agent" || answer.reason === "agent-unavailable") && (
          <>
            {" "}
            <Link href="/wiki/models" className="font-medium underline underline-offset-2">
              Open Model setup
            </Link>
          </>
        )}
      </p>
      {coverage}
    </div>
  );
}

export function WorkspaceAskExchangeView({
  exchange,
  links,
  quotesDefaultOpen = false,
}: {
  exchange: WorkspaceAskExchange;
  /** Only a Page its owner still opens under its Project id is a link. */
  links: CitationLinks;
  quotesDefaultOpen?: boolean;
}) {
  return (
    <div className="space-y-2">
      <AskExchangeFrame
        question={exchange.question}
        error={exchange.error}
        pending={exchange.answer === null && exchange.error === null}
        questionNote={<ContextLine exchange={exchange} />}
      >
        {exchange.answer && <Outcome answer={exchange.answer} links={links} quotesDefaultOpen={quotesDefaultOpen} />}
      </AskExchangeFrame>
      {exchange.restarts && (
        <p role="note" className="border-t border-dashed border-border pt-2 text-center text-[11px] text-muted-foreground" data-ask-restart>
          The Workspace changed here. The turns above stay on screen and are not sent with later questions.
        </p>
      )}
    </div>
  );
}
