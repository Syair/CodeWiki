/**
 * How a reader route learns its project. Every route file under `/wiki` is
 * served twice: at its own path (the legacy tree) and, re-exported, under
 * `/p/[projectId]/wiki` (the canonical tree). The only difference a route
 * sees is whether its params hold a `projectId`.
 */

import { cache, createElement, type ReactNode } from "react";
import { ReaderContent } from "@/components/wiki/project-boundary";
import { readerCheckoutToken } from "@/lib/wiki/workspace/checkout-token";
import { notFound, redirect } from "next/navigation";
import { inProject } from "@/lib/wiki/placement/reader-url";
import { withSearchParams, type PageSearchParams } from "@/lib/wiki/page/page-url";
import { resolveReaderScope, type ReaderScope } from "@/lib/wiki/workspace/reader-scope";

/** The params of any reader route: `projectId` is absent in the legacy tree. */
export type ReaderParams<Extra = unknown> = Promise<{ projectId?: string } & Extra>;

export type ServedScope = Extract<ReaderScope, { kind: "served" }>;

/**
 * One resolution per request. The layout, the page and its metadata all ask,
 * and the registry can change between two reads: three answers could pair
 * one project's sidebar with another project's Page.
 */
export const readerScope = cache(resolveReaderScope);

export const readerCheckout = cache((scope: ServedScope) =>
  readerCheckoutToken(scope.target).catch(() => "unavailable"),
);

/** Share one checkout with the layout on full loads and compare against
 * the resident layout when Next requests only a Page. */
export function pinnedReaderPage<Props extends { params: ReaderParams }>(
  page: (props: Props) => Promise<ReactNode>,
) {
  return async function PinnedReaderPage(props: Props) {
    const scope = await readerScope((await props.params).projectId);
    const checkout = scope.kind === "served" ? await readerCheckout(scope) : null;
    const children = await page(props);
    if (checkout === null || !children) return null;
    return createElement(ReaderContent, { checkout }, children);
  };
}

/**
 * The scope a page renders in, or null when the layout above it is showing
 * why the project cannot be opened (unknown, or held by several checkouts).
 *
 * The two redirects are a page's to make, since only a page knows its own
 * URL: a legacy URL of a project that has a Project id goes to its canonical
 * URL with its query kept, and a project segment that is no Project id is
 * not found.
 */
export async function servedScope(
  params: ReaderParams,
  here: { wikiUrl: string; searchParams?: PageSearchParams },
): Promise<ServedScope | null> {
  const scope = await readerScope((await params).projectId);
  if (scope.kind === "malformed") notFound();
  if (scope.kind === "moved") {
    redirect(inProject(scope.projectId, withSearchParams(here.wikiUrl, here.searchParams ?? {})));
  }
  return scope.kind === "served" ? scope : null;
}
