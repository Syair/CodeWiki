export type HostedPageIdentity = { id: string; slug: string };

export function hostedPageSegment(page: HostedPageIdentity): string {
  return `${page.slug}--${page.id}`;
}

export function hostedPageUrl(
  cloudProjectId: string,
  page: HostedPageIdentity,
): string {
  return `/hosted/projects/${encodeURIComponent(cloudProjectId)}/wiki/${encodeURIComponent(hostedPageSegment(page))}`;
}
