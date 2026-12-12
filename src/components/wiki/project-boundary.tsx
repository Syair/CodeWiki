"use client";

import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { splitProjectPath } from "@/lib/wiki/placement/reader-url";
import { useProjectScope } from "./project-link";

const LoadedCheckout = createContext<string | null>(null);

/** Next keeps the layout on a soft navigation. A new server Page can
 * therefore belong to a different checkout even under the same URL id. */
export function ReaderContent({ checkout, children }: { checkout: string; children?: ReactNode }) {
  const loaded = useContext(LoadedCheckout);
  if (!loaded || loaded === checkout) return children;
  return (
    <div role="alert" className="m-auto max-w-md p-6">
      <p>The checkout changed while this tab was open.</p>
      <button className="mt-3 underline" onClick={() => window.location.reload()}>Reload the current checkout</button>
    </div>
  );
}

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
export function ProjectBoundary({ children, checkout }: { children: ReactNode; checkout: string }) {
  const [initial] = useState(checkout);
  const shown = useProjectScope().projectId ?? NO_PROJECT;
  const loaded = useSyncExternalStore(neverChanges, documentProject, () => null);
  const crossed = (loaded !== null && loaded !== shown) || initial !== checkout;
  useEffect(() => {
    if (crossed) window.location.reload();
  }, [crossed]);
  return crossed ? null : <LoadedCheckout value={initial}>{children}</LoadedCheckout>;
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
