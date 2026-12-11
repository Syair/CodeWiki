import Form from "next/form";
import { Search, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { pageUrl, slugPageUrl, withSearchParams } from "@/lib/wiki/page/page-url";
import { inProject } from "@/lib/wiki/placement/reader-url";
import { workspaceUrl } from "@/lib/wiki/workspace/workspace-url";
import type { MemberSearchResult } from "@/lib/wiki/workspace/workspace-search";
import { FIELD } from "@/components/wiki/workspace-editor";

/** A member name may be one unbroken word: it breaks rather than widen a phone screen. */
const WRAP = "[overflow-wrap:anywhere]";

/**
 * **Workspace search** as the Workspace shell offers it (COD-302): a form
 * that opens the Search screen, `/w/<id>/search?q=…`, and the results that
 * screen draws. The query lives in the URL and the screen is rendered for the
 * Workspace the URL names, so a result is never shown under another
 * Workspace, and Back, a reload or a shared link reach the same answer.
 *
 * Results stay grouped by member, each member's in its own corpus's order
 * and never merged into one ranking. A hit opens at its member's own address
 * (`/p/<projectId>/wiki/…`); a member that cannot be opened by its id says
 * why, and its hits are not links.
 */
export function WorkspaceSearchForm({
  workspace,
  query = "",
  idPrefix,
}: {
  workspace: { id: string; name: string };
  query?: string;
  /** Unique per form on a screen: the label names its field by id. */
  idPrefix: string;
}) {
  return (
    // A GET form: submitting it navigates to the Search screen with `?q=`, inside the app.
    <Form action={workspaceUrl(workspace.id, "search")} role="search" className="mt-2 flex gap-2">
      <label htmlFor={`${idPrefix}-query`} className="sr-only">
        Search every member&rsquo;s wiki
      </label>
      <input
        // A new query on screen starts the field from it again.
        key={query}
        id={`${idPrefix}-query`}
        name="q"
        type="search"
        required
        defaultValue={query}
        placeholder="Search page text and capabilities in every member…"
        className={FIELD}
      />
      {/* Outlined: the filled primary fails contrast in dark mode (COD-232), and this one is on every Search screen. */}
      <Button type="submit" variant="outline">
        <Search className="size-3.5" aria-hidden="true" />
        Search
      </Button>
    </Form>
  );
}

const HIT =
  "block w-full rounded-md px-3 py-2 text-left transition-colors motion-reduce:transition-none hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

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

export function SearchResults({ query, members }: { query: string; members: MemberSearchResult[] }) {
  const searched = members.filter((member) => !member.gap);
  const skipped = members.length - searched.length;
  const hits = members.reduce((n, m) => n + m.pages.length + m.capabilities.length, 0);
  return (
    <div className="mt-4">
      {/* It echoes the query, which may be one unbroken token. */}
      <p role="status" className={`text-xs text-muted-foreground ${WRAP}`}>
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
              <h2 className={`min-w-0 text-sm font-semibold ${WRAP}`}>{member.name}</h2>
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
