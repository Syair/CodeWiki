"use client";

import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import { splitProjectPath } from "@/lib/wiki/placement/reader-url";
import { useProjectScope } from "./project-link";

/**
 * One document, one project.
 *
 * The reader keeps client state at module level: the Planning feed, the Ask
 * transcript, every in-flight read that concurrent surfaces share. None of it
 * is keyed by project, and it does not need to be while a document only ever
 * shows the project it was loaded for. A link, the back button or a redirect
 * can still take a tab from one project's URL to another's without a page
 * load, and the new project's reader would then draw the old project's run
 * and conversation.
 *
 * This boundary sits around the reader and holds that line: when the tab's
 * URL names another project than the one the document was loaded for, it
 * draws nothing and reloads the document at the new URL, which resets every
 * such store at once, the ones nobody has listed included.
 */
export function ProjectBoundary({ children }: { children: ReactNode }) {
  const shown = useProjectScope().projectId ?? NO_PROJECT;
  const loaded = useSyncExternalStore(neverChanges, documentProject, () => null);
  const crossed = loaded !== null && loaded !== shown;
  useEffect(() => {
    if (crossed) window.location.reload();
  }, [crossed]);
  return crossed ? null : children;
}

/** A legacy `/wiki/...` URL names no project; every such URL is the same "project" here. */
const NO_PROJECT = "";

let loadedFor: string | undefined;

/** The project this document was loaded for: read from its URL once, on the first ask. */
function documentProject(): string {
  return (loadedFor ??= splitProjectPath(window.location.pathname).projectId ?? NO_PROJECT);
}

function neverChanges(): () => void {
  return () => {};
}
