"use client";

import { useState, useTransition } from "react";
import { FolderSearch, GitFork } from "lucide-react";
import { bindProjectCheckout } from "@/lib/projects/projects-client";
import { describeFailure } from "@/lib/http/action-result";
import { actionButtonVariants } from "@/components/ui/button";
import { useRouter } from "@/components/wiki/project-link";

/** A registered directory whose wiki holds the Project id a link named. */
export type CheckoutChoice = { name: string; path: string; wikiDir: string };

/**
 * What a canonical URL shows in place of the reader when its Project id does
 * not lead to one checkout on this machine. It never offers the app's current
 * project as a stand-in: the link named a project, and opening another one
 * under its URL is the failure the Project id exists to prevent.
 */
export type ProjectUnavailableProps =
  | { kind: "unknown"; projectId: string }
  | { kind: "ambiguous"; projectId: string; checkouts: CheckoutChoice[] };

export function ProjectUnavailable(props: ProjectUnavailableProps) {
  return (
    <div data-scroll-container className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-2xl px-4 pb-24 pt-16 sm:px-8">
        {props.kind === "unknown" ? (
          <UnknownProject projectId={props.projectId} />
        ) : (
          <AmbiguousProject projectId={props.projectId} checkouts={props.checkouts} />
        )}
      </div>
    </div>
  );
}

function ProjectIdLine({ projectId }: { projectId: string }) {
  return (
    <p className="mt-3 text-sm text-muted-foreground">
      Project id{" "}
      <code className="break-all rounded bg-muted px-1.5 py-0.5 font-mono text-[12px] text-foreground">
        {projectId}
      </code>
    </p>
  );
}

function UnknownProject({ projectId }: { projectId: string }) {
  return (
    <section aria-labelledby="project-unavailable-title">
      <h1
        id="project-unavailable-title"
        className="flex items-center gap-2 text-xl font-semibold tracking-tight"
      >
        <FolderSearch className="size-5 shrink-0 text-muted-foreground" aria-hidden />
        This project is not registered on this machine
      </h1>
      <ProjectIdLine projectId={projectId} />
      <p className="mt-4 text-sm leading-relaxed">
        The link names a project by its Project id, and no directory registered here holds a wiki
        with that id. CodeWiki does not open another project in its place.
      </p>
      <p className="mt-3 text-sm leading-relaxed">
        To open the link, add the directory of that project with the project switcher in the
        header. Its wiki must hold this Project id in <code>policy.json</code>, which a clone of
        the wiki already does.
      </p>
    </section>
  );
}

function AmbiguousProject({
  projectId,
  checkouts,
}: {
  projectId: string;
  checkouts: CheckoutChoice[];
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [binding, setBinding] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const bind = async (path: string) => {
    setError(null);
    setBinding(path);
    const result = await bindProjectCheckout({ projectId, path });
    if (!result.ok) {
      setBinding(null);
      setError(describeFailure(result, "Choosing the checkout"));
      return;
    }
    // The same URL now resolves to the chosen checkout.
    startTransition(() => router.refresh());
  };

  return (
    <section aria-labelledby="project-unavailable-title">
      <h1
        id="project-unavailable-title"
        className="flex items-center gap-2 text-xl font-semibold tracking-tight"
      >
        <GitFork className="size-5 shrink-0 text-muted-foreground" aria-hidden />
        Several checkouts hold this project
      </h1>
      <ProjectIdLine projectId={projectId} />
      <p className="mt-4 text-sm leading-relaxed">
        {checkouts.length} registered directories hold a wiki with this Project id, and a link
        does not say which one it means. Choose the checkout this machine opens for it. The
        choice is kept on this machine only and you can change it by choosing again.
      </p>
      <ul className="mt-5 space-y-2">
        {checkouts.map((checkout) => (
          <li
            key={checkout.path}
            className="flex flex-wrap items-center gap-3 rounded-lg border border-border px-4 py-3"
          >
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{checkout.name}</p>
              <p className="break-all font-mono text-[12px] text-muted-foreground">
                {checkout.path}
              </p>
            </div>
            <button
              type="button"
              className={actionButtonVariants({ variant: "secondary" })}
              disabled={binding !== null || isPending}
              onClick={() => void bind(checkout.path)}
            >
              {binding === checkout.path ? "Opening…" : "Use this checkout"}
            </button>
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
