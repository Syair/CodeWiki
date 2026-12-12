/**
 * The request header that names the project an app API request acts on: the
 * **Project id** of the canonical reader URL the request was sent from. The
 * client transport attaches it (`action-result.ts`) and `requireProjectTarget`
 * resolves it. A header and not a query parameter or a body field, so no
 * route's own wire shape changes and a GET can carry it.
 */
export const PROJECT_ID_HEADER = "x-codewiki-project";

/** Physical source + wiki the server rendered, including for a legacy URL. */
export const PROJECT_CHECKOUT_HEADER = "x-codewiki-checkout";

export function tabCheckout(): string | undefined {
  return typeof document === "undefined"
    ? undefined
    : document.querySelector<HTMLElement>("[data-codewiki-checkout]")?.dataset.codewikiCheckout;
}

/**
 * The project segment of a canonical reader path (`/p/<segment>/wiki/...`),
 * as the path spells it; null for any other path. Whether the segment is a
 * Project id is the server's to judge: the transport only repeats what the
 * tab's URL says, and this layer knows nothing of the id's format.
 */
export function projectSegmentOfPath(pathname: string): string | null {
  return /^\/p\/([^/]+)\/wiki(?:\/|$)/.exec(pathname)?.[1] ?? null;
}
