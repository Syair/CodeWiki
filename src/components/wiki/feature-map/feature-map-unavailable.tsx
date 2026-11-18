import { FileWarning, FileX2, LayoutGrid, Lock } from "lucide-react";
import type { FeatureMapLoad } from "@/lib/wiki/feature-map/load";
import { Link } from "@/components/wiki/project-link";

/** A failed read of the Feature map. Each outcome is its own state: none is "no Feature map". */
export type FeatureMapFailure = Exclude<FeatureMapLoad, { status: "ok" }>;

/** Problems listed before the rest collapse into a count. */
const PROBLEMS_SHOWN = 12;

const LINK =
  "font-medium text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground";

function FileLine({ fileLabel }: { fileLabel: string }) {
  return (
    <p className="mt-3 text-sm text-muted-foreground">
      File{" "}
      <code className="break-all rounded bg-muted px-1.5 py-0.5 font-mono text-[12px] text-foreground">
        {fileLabel}
      </code>
    </p>
  );
}

/** What still works. The reader and the search do not depend on the Feature map. */
function StillWorks() {
  return (
    <p className="mt-4 text-sm leading-relaxed">
      The wiki&apos;s Pages do not depend on the Feature map. Open one from the sidebar, search
      them with the palette, or see what the wiki covers on the{" "}
      <Link href="/wiki/coverage" className={LINK}>
        Coverage
      </Link>{" "}
      page.
    </p>
  );
}

function Body({
  failure,
  fileLabel,
  generate,
}: {
  failure: FeatureMapFailure;
  fileLabel: string;
  generate?: React.ReactNode;
}) {
  const title = "text-xl font-semibold tracking-tight";
  switch (failure.status) {
    case "missing":
      return (
        <>
          <h1 id="feature-map-unavailable-title" className={`flex items-center gap-2 ${title}`}>
            <LayoutGrid className="size-5 shrink-0 text-muted-foreground" aria-hidden />
            This wiki has no Feature map yet
          </h1>
          <p className="mt-4 text-sm leading-relaxed">
            A Feature map lists what the app does for its users, one Feature at a time, and leads
            from each Feature to the Pages and State charts that explain it. This wiki does not
            have one: nothing is wrong, and nothing was lost.
          </p>
          <FileLine fileLabel={fileLabel} />
          {generate && <div className="mt-6">{generate}</div>}
          <StillWorks />
          <p className="mt-4 text-sm leading-relaxed">
            To grow the wiki itself, go to{" "}
            <Link href="/wiki/plan" className={LINK}>
              Plan pages
            </Link>
            .
          </p>
        </>
      );
    case "corrupt":
      return (
        <>
          <h1 id="feature-map-unavailable-title" className={`flex items-center gap-2 ${title}`}>
            <FileWarning className="size-5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
            The Feature map is damaged
          </h1>
          <p className="mt-4 text-sm leading-relaxed">
            The file exists and is not a valid Feature map, so none of it is shown. CodeWiki does
            not repair or overwrite it: correct the file, or restore it from version control.
          </p>
          <FileLine fileLabel={fileLabel} />
          <h2 className="mt-5 text-sm font-semibold">
            {failure.problems.length === 1 ? "1 problem" : `${failure.problems.length} problems`}
          </h2>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
            {failure.problems.slice(0, PROBLEMS_SHOWN).map((problem, index) => (
              <li key={index} className="break-words">
                {problem}
              </li>
            ))}
          </ul>
          {failure.problems.length > PROBLEMS_SHOWN && (
            <p className="mt-2 text-sm text-muted-foreground">
              And {failure.problems.length - PROBLEMS_SHOWN} more.
            </p>
          )}
          <StillWorks />
        </>
      );
    case "unsupported-version":
      return (
        <>
          <h1 id="feature-map-unavailable-title" className={`flex items-center gap-2 ${title}`}>
            <FileX2 className="size-5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
            This Feature map needs another CodeWiki version
          </h1>
          <p className="mt-4 text-sm leading-relaxed">
            The file is a Feature map of schema version {failure.found}, and this CodeWiki reads
            version {failure.supported}. Its content was not judged and nothing was changed.
            Open the project with a CodeWiki that reads version {failure.found}.
          </p>
          <FileLine fileLabel={fileLabel} />
          <StillWorks />
        </>
      );
    case "unreadable":
      return (
        <>
          <h1 id="feature-map-unavailable-title" className={`flex items-center gap-2 ${title}`}>
            <Lock className="size-5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
            The Feature map file could not be read
          </h1>
          <p className="mt-4 text-sm leading-relaxed">
            The file exists and the system refused to read it, so whether it holds a valid
            Feature map is not known.
          </p>
          <FileLine fileLabel={fileLabel} />
          <p className="mt-3 break-words rounded-md border border-border bg-muted/40 px-3 py-2 font-mono text-[12px]">
            {failure.reason}
          </p>
          <StillWorks />
        </>
      );
  }
}

/**
 * What the Feature map route shows when the map cannot be read. The four
 * outcomes of the loader never share a message: a wiki with no map is asked
 * for nothing, and a map that is damaged, from another version or unreadable
 * must not look like one that was never written.
 */
export function FeatureMapUnavailable({
  failure,
  fileLabel,
  notice,
  generate,
}: {
  failure: FeatureMapFailure;
  /** The map's file, as a path a person can find. */
  fileLabel: string;
  notice?: React.ReactNode;
  /**
   * The action that generates a Feature map, shown only where the wiki has
   * none. A map that is damaged, from another version or unreadable is never
   * offered a generation: nothing writes over a file it cannot read.
   */
  generate?: React.ReactNode;
}) {
  return (
    <div
      role="region"
      aria-label="Feature map"
      tabIndex={0}
      data-scroll-container
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <section
        aria-labelledby="feature-map-unavailable-title"
        data-feature-map-status={failure.status}
        className="mx-auto max-w-2xl px-4 pb-24 pt-12 sm:px-8 sm:pt-16"
      >
        <Body failure={failure} fileLabel={fileLabel} generate={generate} />
        {notice}
      </section>
    </div>
  );
}
