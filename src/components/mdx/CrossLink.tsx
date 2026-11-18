"use client";

import { createContext, useContext } from "react";
import { BookOpen } from "lucide-react";
import type { AuthoredProps } from "@/lib/wiki/page/component-vocabulary";
import { Link } from "@/components/wiki/project-link";

/** The props off the authored tag: the bound target id when the
 * link has been bound, and the visible title. Navigation resolves id-first
 * so a link survives its target being retitled on regen. */
type CrossLinkTarget = AuthoredProps<"CrossLink">;

type CrossLinkContextValue = {
  /**
   * Where this cross-link points, or null when nothing in the wiki matches (an
   * unbound link, a deleted target) — the reader owns that resolution because it
   * is the surface holding the page list.
   */
  resolveHref?: (target: CrossLinkTarget) => string | null;
};

const CrossLinkContext = createContext<CrossLinkContextValue>({});

export const CrossLinkProvider = CrossLinkContext.Provider;

const STYLE =
  "inline-flex items-center gap-1 rounded-md border border-dashed border-primary/40 px-1.5 py-0.5 align-baseline text-[0.85em] text-primary transition-colors";

/**
 * A link from one page to another, written as `<CrossLink page="…" />`.
 *
 * It renders an `<a>`, not a `<button>` calling `router.push`, which would
 * look identical and behave like nothing else in a document: no middle-click,
 * no Cmd-click into a new tab, no "Copy link address", no status-bar preview,
 * nothing for a crawler or a screen reader's list of links. Inside prose — where
 * a cross-link always sits — a link that cannot be opened in a new tab is the
 * one thing a reader is most likely to want.
 *
 * When the target cannot be resolved it renders as text rather than a dead link:
 * an unbound cross-link should not look like something you can follow.
 */
export function CrossLink({ id, page }: CrossLinkTarget) {
  const { resolveHref } = useContext(CrossLinkContext);
  const href = resolveHref?.({ id, page }) ?? null;

  if (href === null) {
    return (
      <span className={`${STYLE} opacity-70`} title="This page is not in the wiki">
        <BookOpen className="size-3 shrink-0" aria-hidden="true" />
        {page}
      </span>
    );
  }

  return (
    <Link href={href} className={`${STYLE} hover:border-primary hover:bg-primary/10`}>
      <BookOpen className="size-3 shrink-0" aria-hidden="true" />
      {page}
    </Link>
  );
}
