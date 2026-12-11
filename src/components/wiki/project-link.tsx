"use client";

/**
 * The app's link layer, and the one place a reader URL gains its project
 * (CONTEXT.md, **Project id**).
 *
 * Everything below it speaks project-relative URLs: `canonicalPageUrl`, the
 * Routing map's `url`, a hand-written `/wiki/plan`. {@link Link} and
 * {@link useRouter} take those and keep them inside the project the tab's own
 * URL names, so a link written without a thought for projects cannot leave
 * the tab's project for the app's current one. On a legacy `/wiki/...` URL,
 * which names no project, they pass every URL through unchanged.
 *
 * They replace `next/link` and `next/navigation`'s `useRouter` and
 * `usePathname` everywhere, and `eslint.config.mjs` refuses those imports
 * outside this file.
 */

import NextLink from "next/link";
import { usePathname as useNextPathname, useRouter as useNextRouter } from "next/navigation";
import { useMemo, type ComponentProps } from "react";
import { scopedWikiUrl, splitProjectPath } from "@/lib/wiki/placement/reader-url";
import type { ProjectId } from "@/lib/wiki/placement/policy";

export { useLinkStatus } from "next/link";

/** A project-relative reader URL: `/wiki` itself or anything under it. */
const WIKI_URL = /^\/wiki(?=$|[/?#])/;

/** `href` inside `projectId`'s reader; any URL that is not a `/wiki` URL is returned as it is. */
export function scopedHref(projectId: ProjectId | null, href: string): string {
  return WIKI_URL.test(href) ? scopedWikiUrl(projectId, href) : href;
}

/**
 * The project the tab's URL names, and the tab's path inside it. Read from
 * the URL and from nothing else: it is the one thing two tabs do not share.
 */
export function useProjectScope(): { projectId: ProjectId | null; wikiPath: string } {
  const pathname = useNextPathname() ?? "";
  return useMemo(() => splitProjectPath(pathname), [pathname]);
}

/** The tab's path as a project-relative `/wiki/...` path, whichever tree serves it. */
export function useWikiPathname(): string {
  return useProjectScope().wikiPath;
}

/** A function that keeps a project-relative URL inside the tab's project. */
export function useScopedHref(): (href: string) => string {
  const { projectId } = useProjectScope();
  return useMemo(() => (href: string) => scopedHref(projectId, href), [projectId]);
}

type LinkProps = Omit<ComponentProps<typeof NextLink>, "href"> & { href: string };

/** `next/link`, for a URL that stays inside the tab's project. */
export function Link({ href, ...rest }: LinkProps) {
  const scoped = useScopedHref();
  return <NextLink href={scoped(href)} {...rest} />;
}

type NextRouter = ReturnType<typeof useNextRouter>;

/**
 * `next/navigation`'s router, whose `push`, `replace` and `prefetch` keep a
 * project-relative URL inside the tab's project.
 */
export function useRouter(): NextRouter {
  const router = useNextRouter();
  const scoped = useScopedHref();
  return useMemo(
    () => ({
      ...router,
      push: (href, ...rest) => router.push(scoped(href), ...rest),
      replace: (href, ...rest) => router.replace(scoped(href), ...rest),
      prefetch: (href, ...rest) => router.prefetch(scoped(href), ...rest),
    }),
    [router, scoped],
  );
}
