export type HostedPageIdentity = { id: string; slug: string };

export function hostedPageSegment(page: HostedPageIdentity): string {
  return `${page.slug}--${page.id}`;
}

export function hostedPageUrl(
  cloudProjectId: string,
  page: HostedPageIdentity,
  snapshotId?: string,
): string {
  const path = `/hosted/projects/${encodeURIComponent(cloudProjectId)}/wiki/${encodeURIComponent(hostedPageSegment(page))}`;
  return snapshotId ? `${path}?snapshot=${encodeURIComponent(snapshotId)}` : path;
}
