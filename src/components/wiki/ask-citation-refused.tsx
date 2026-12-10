import { TriangleAlert } from "lucide-react";

/**
 * A followed Workspace Ask citation that is not opened (COD-305): its Project
 * id no longer opens the checkout the answer read, or the request could not
 * check it. Shown both where the citation is followed and where the Page
 * would be served, so a rebinding between the two requests is refused alike.
 */
export function AskCitationRefused({
  reason,
  back,
  title = "This cited Page is not opened",
}: {
  reason: string;
  back?: { href: string; label: string };
  title?: string;
}) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <section
        aria-labelledby="ask-citation-refused-title"
        data-ask-citation-refused
        className="mx-auto max-w-2xl px-4 pb-24 pt-12 sm:px-8"
      >
        <h1 id="ask-citation-refused-title" className="flex items-center gap-2 text-xl font-semibold">
          <TriangleAlert className="size-5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
          {title}
        </h1>
        <p className="mt-3 text-sm leading-relaxed [overflow-wrap:anywhere]">{reason}</p>
        {back && (
          <p className="mt-6">
            <a href={back.href} className="text-sm font-medium text-primary underline-offset-2 hover:underline">
              {back.label}
            </a>
          </p>
        )}
      </section>
    </div>
  );
}

/** Said where a Page is served under a Project id that now opens another checkout than the one checked. */
export const CHECKOUT_MOVED_REASON =
  "This link was checked against one checkout, and its Project id now opens another one, so this Page is not shown from it. Ask the question again to read the Page where the Project id opens now.";
