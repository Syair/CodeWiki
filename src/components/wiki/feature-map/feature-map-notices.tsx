import type { FeatureId } from "@/lib/wiki/feature-map/id";
import { featureWikiUrl } from "@/lib/wiki/placement/reader-url";
import { Link } from "@/components/wiki/project-link";

const BOX = "mt-6 rounded-lg border border-border bg-muted/40 px-4 py-3 text-sm leading-relaxed";
const ID = "break-all rounded bg-muted px-1 py-px font-mono text-[12px]";
const LINK =
  "font-medium text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground";

/**
 * A URL named a Feature id this Feature map does not hold. The id is shown
 * and nothing is matched by name: a Feature that was renamed keeps its id,
 * so a missing id means the Feature moved to another map or was removed.
 *
 * When the map retired that id, it says so, with the name the Feature had
 * and a link to each Feature that took its place.
 */
export function FeatureGoneNotice({
  featureId,
  retired,
}: {
  featureId: string;
  retired?: { name: string; successors: readonly { featureId: FeatureId; name: string }[] } | null;
}) {
  if (retired) {
    return (
      <div role="status" data-feature-gone="retired" className={BOX}>
        <p className="font-semibold">This Feature was removed</p>
        <p className="mt-1">
          “{retired.name}” (<code className={ID}>{featureId}</code>) was retired from this Feature map.{" "}
          {retired.successors.length > 0 ? (
            <>
              It was replaced by{" "}
              {retired.successors.map((successor, index) => (
                <span key={successor.featureId}>
                  {index > 0 && ", "}
                  <Link href={featureWikiUrl(successor)} className={LINK}>
                    {successor.name}
                  </Link>
                </span>
              ))}
              .
            </>
          ) : (
            <>Nothing took its place: the behaviour is gone from the product.</>
          )}
        </p>
      </div>
    );
  }
  return (
    <div role="status" data-feature-gone className={BOX}>
      <p className="font-semibold">This Feature moved or was removed</p>
      <p className="mt-1">
        The link names the Feature <code className={ID}>{featureId}</code>, and this Feature map
        holds no Feature with that id. Nothing was matched by name: pick the Feature you were
        looking for from the map below.
      </p>
    </div>
  );
}

/**
 * A URL opened the map on a Feature domain this Feature map does not hold.
 * The first level is shown below it, so the reader picks from what is there.
 */
export function FeatureDomainGoneNotice({ domain }: { domain: string }) {
  return (
    <div role="status" data-feature-domain-gone className={BOX}>
      <p className="font-semibold">This Feature domain is not in the map</p>
      <p className="mt-1">
        The link opens the Feature domain <code className={ID}>{domain}</code>, and this Feature
        map holds none with that id. Pick a Feature domain from the map below.
      </p>
    </div>
  );
}

/**
 * A Page whose storage slug is `features`. `/wiki/features` was that Page's
 * legacy URL and is the Feature map's now, so the Page is named here with the
 * way that still reaches it.
 */
export function ShadowedPageNotice({
  page,
}: {
  page: { title: string; fileLabel: string; url: string | null };
}) {
  return (
    <div role="note" data-shadowed-page className={BOX}>
      <p className="font-semibold">A Page of this wiki is stored under this address</p>
      <p className="mt-1">
        <code className={ID}>{page.fileLabel}</code> holds the Page “{page.title}”. Its old
        address now opens the Feature map.{" "}
        {page.url ? (
          <>
            The Page is unchanged and opens at{" "}
            <Link href={page.url} className={LINK}>
              its permanent link
            </Link>
            .
          </>
        ) : (
          <>
            The Page has no id yet, so it has no permanent link: rename the file to read it
            again.
          </>
        )}
      </p>
    </div>
  );
}
