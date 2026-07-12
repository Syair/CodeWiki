import type {
  AuthorizedProjectsSearchResult,
  CloudProjectSummary,
  CloudProjectInvitation,
  CloudProjectDeletionReceipt,
  CloudProjectExport,
  CloudWorkspaceStorageUsage,
  CloudProjectMember,
  CloudProjectRef,
  CloudSnapshotSummary,
  CloudSnapshotAsset,
  CompleteSnapshotPublication,
  CloudPublicConfig,
  CurrentCloudPage,
  HostedWikiData,
  OnePagePublication,
  PageReviewState,
  ProjectSnapshotSearchResult,
  PublishOnePageResult,
  PublishCompleteSnapshotResult,
  RetainedSnapshotDeletionResult,
} from "./contracts";

type FetchPort = typeof fetch;

function headers(config: CloudPublicConfig, accessToken: string) {
  return {
    apikey: config.publishableKey,
    authorization: `Bearer ${accessToken}`,
    "content-type": "application/json",
  };
}

async function cloudRequest<T>(
  config: CloudPublicConfig,
  accessToken: string,
  path: string,
  init: RequestInit,
  fetcher: FetchPort,
): Promise<T> {
  const response = await fetcher(`${config.url}${path}`, {
    ...init,
    headers: { ...headers(config, accessToken), ...init.headers },
    cache: "no-store",
  });
  const raw = await response.text();
  if (!response.ok) {
    let message = raw || `Cloud request failed (${response.status})`;
    try {
      const parsed = JSON.parse(raw) as { message?: string };
      if (parsed.message) message = parsed.message;
    } catch {
      // Preserve a non-JSON response.
    }
    throw new Error(message);
  }
  return (raw ? JSON.parse(raw) : undefined) as T;
}

export async function listOwnedCloudProjects(
  config: CloudPublicConfig,
  accessToken: string,
  fetcher: FetchPort = fetch,
): Promise<CloudProjectSummary[]> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/cloud_projects?select=id,name,workspace_id&order=created_at.asc",
    { method: "GET" },
    fetcher,
  );
}

export async function createPersonalCloudProject(
  config: CloudPublicConfig,
  accessToken: string,
  name: string,
  fetcher: FetchPort = fetch,
): Promise<string> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/create_personal_cloud_project",
    { method: "POST", body: JSON.stringify({ p_project_name: name }) },
    fetcher,
  );
}

export async function inviteCloudProjectViewer(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  email: string,
  fetcher: FetchPort = fetch,
): Promise<string> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/invite_cloud_project_viewer",
    {
      method: "POST",
      body: JSON.stringify({
        p_target_project_id: cloudProjectId,
        p_email: email,
      }),
    },
    fetcher,
  );
}

export async function listCloudProjectMembers(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  fetcher: FetchPort = fetch,
): Promise<CloudProjectMember[]> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/list_cloud_project_members",
    {
      method: "POST",
      body: JSON.stringify({ p_target_project_id: cloudProjectId }),
    },
    fetcher,
  );
}

export async function listMyCloudProjectInvitations(
  config: CloudPublicConfig,
  accessToken: string,
  fetcher: FetchPort = fetch,
): Promise<CloudProjectInvitation[]> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/list_my_cloud_project_invitations",
    { method: "POST", body: "{}" },
    fetcher,
  );
}

export async function acceptCloudProjectInvitation(
  config: CloudPublicConfig,
  accessToken: string,
  invitationId: string,
  fetcher: FetchPort = fetch,
): Promise<string> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/accept_cloud_project_invitation",
    {
      method: "POST",
      body: JSON.stringify({ p_invitation_id: invitationId }),
    },
    fetcher,
  );
}

export async function revokeCloudProjectMember(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  userId: string,
  fetcher: FetchPort = fetch,
): Promise<void> {
  await cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/revoke_cloud_project_member",
    {
      method: "POST",
      body: JSON.stringify({
        p_target_project_id: cloudProjectId,
        p_target_user_id: userId,
      }),
    },
    fetcher,
  );
}

export async function publishOnePage(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  publication: OnePagePublication,
  fetcher: FetchPort = fetch,
): Promise<PublishOnePageResult> {
  const rows = await cloudRequest<Array<{ snapshot_id: string; created: boolean }>>(
    config,
    accessToken,
    "/rest/v1/rpc/publish_one_page",
    {
      method: "POST",
      body: JSON.stringify({
        p_target_project_id: cloudProjectId,
        p_source_repository: publication.sourceRevision.repository,
        p_source_ref: publication.sourceRevision.ref,
        p_source_commit_sha: publication.sourceRevision.commitSha,
        p_wiki_revision: publication.wikiRevision,
        p_schema_version: publication.schemaVersion,
        p_page_id: publication.page.id,
        p_page_slug: publication.page.slug,
        p_page_title: publication.page.title,
        p_page_mdx: publication.page.mdx,
        p_page_content_sha256: publication.page.contentSha256,
      }),
    },
    fetcher,
  );
  const row = rows[0];
  if (!row) throw new Error("Cloud publication returned no snapshot");
  return { snapshotId: row.snapshot_id, created: row.created };
}

export async function getCurrentCloudPage(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  slug: string,
  fetcher: FetchPort = fetch,
): Promise<CurrentCloudPage | null> {
  const rows = await cloudRequest<CurrentCloudPage[]>(
    config,
    accessToken,
    "/rest/v1/rpc/get_current_page",
    {
      method: "POST",
      body: JSON.stringify({
        p_target_project_id: cloudProjectId,
        p_target_slug: slug,
      }),
    },
    fetcher,
  );
  return rows[0] ?? null;
}

export async function publishCompleteSnapshot(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  publication: CompleteSnapshotPublication,
  fetcher: FetchPort = fetch,
): Promise<PublishCompleteSnapshotResult> {
  const rows = await cloudRequest<Array<{
    snapshot_id: string;
    created: boolean;
    inserted_blobs: number;
    reused_blobs: number;
  }>>(
    config,
    accessToken,
    "/rest/v1/rpc/publish_complete_snapshot",
    {
      method: "POST",
      body: JSON.stringify({
        p_target_project_id: cloudProjectId,
        p_source_repository: publication.sourceRevision.repository,
        p_source_ref: publication.sourceRevision.ref,
        p_source_commit_sha: publication.sourceRevision.commitSha,
        p_wiki_revision: publication.wikiRevision,
        p_schema_version: publication.schemaVersion,
        p_manifest_json: publication.manifestJson,
        p_pages: publication.pages,
        p_routing_map_json: publication.routingMap.json,
        p_routing_map_sha256: publication.routingMap.contentSha256,
        p_assets: publication.assets,
      }),
    },
    fetcher,
  );
  const row = rows[0];
  if (!row) throw new Error("Cloud publication returned no snapshot");
  return {
    snapshotId: row.snapshot_id,
    created: row.created,
    insertedBlobs: row.inserted_blobs,
    reusedBlobs: row.reused_blobs,
  };
}

export async function getHostedWiki(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  pageKey: string,
  snapshotId?: string,
  fetcher: FetchPort = fetch,
): Promise<HostedWikiData | null> {
  return cloudRequest(
    config,
    accessToken,
    snapshotId ? "/rest/v1/rpc/get_snapshot_wiki" : "/rest/v1/rpc/get_hosted_wiki",
    {
      method: "POST",
      body: JSON.stringify({
        p_target_project_id: cloudProjectId,
        ...(snapshotId ? { p_snapshot_id: snapshotId } : {}),
        p_page_key: pageKey,
      }),
    },
    fetcher,
  );
}

export async function listProjectSnapshots(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  fetcher: FetchPort = fetch,
): Promise<CloudSnapshotSummary[]> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/list_project_snapshots",
    {
      method: "POST",
      body: JSON.stringify({ p_target_project_id: cloudProjectId }),
    },
    fetcher,
  );
}

export async function getSnapshotAsset(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  snapshotId: string,
  path: string,
  fetcher: FetchPort = fetch,
): Promise<CloudSnapshotAsset | null> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/get_snapshot_asset",
    {
      method: "POST",
      body: JSON.stringify({
        p_target_project_id: cloudProjectId,
        p_snapshot_id: snapshotId,
        p_path: path,
      }),
    },
    fetcher,
  );
}

export async function searchProjectSnapshot(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  snapshotId: string,
  query: string,
  fetcher: FetchPort = fetch,
): Promise<ProjectSnapshotSearchResult> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/search_project_snapshot",
    {
      method: "POST",
      body: JSON.stringify({
        p_target_project_id: cloudProjectId,
        p_snapshot_id: snapshotId,
        p_query: query,
      }),
    },
    fetcher,
  );
}

export async function listProjectRefs(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  fetcher: FetchPort = fetch,
): Promise<CloudProjectRef[]> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/list_project_refs",
    {
      method: "POST",
      body: JSON.stringify({ p_target_project_id: cloudProjectId }),
    },
    fetcher,
  );
}

export async function archiveProjectRef(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  sourceRef: string,
  fetcher: FetchPort = fetch,
): Promise<void> {
  await cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/archive_project_ref",
    {
      method: "POST",
      body: JSON.stringify({
        p_target_project_id: cloudProjectId,
        p_source_ref: sourceRef,
      }),
    },
    fetcher,
  );
}

export async function searchAuthorizedProjects(
  config: CloudPublicConfig,
  accessToken: string,
  query: string,
  filters: { projectId?: string; pageType?: string } = {},
  fetcher: FetchPort = fetch,
): Promise<AuthorizedProjectsSearchResult> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/search_authorized_projects",
    {
      method: "POST",
      body: JSON.stringify({
        p_query: query,
        p_project_id: filters.projectId ?? null,
        p_page_type: filters.pageType ?? null,
      }),
    },
    fetcher,
  );
}

export async function getPageReviewState(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  snapshotId: string,
  pageId: string,
  fetcher: FetchPort = fetch,
): Promise<PageReviewState> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/get_page_review_state",
    {
      method: "POST",
      body: JSON.stringify({
        p_target_project_id: cloudProjectId,
        p_snapshot_id: snapshotId,
        p_page_id: pageId,
      }),
    },
    fetcher,
  );
}

export async function createReviewThread(
  config: CloudPublicConfig,
  accessToken: string,
  input: {
    cloudProjectId: string;
    snapshotId: string;
    pageId: string;
    anchorType: "page" | "heading" | "citation";
    anchorKey: string;
    anchorLabel: string;
    body: string;
  },
  fetcher: FetchPort = fetch,
): Promise<string> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/create_review_thread",
    {
      method: "POST",
      body: JSON.stringify({
        p_target_project_id: input.cloudProjectId,
        p_snapshot_id: input.snapshotId,
        p_page_id: input.pageId,
        p_anchor_type: input.anchorType,
        p_anchor_key: input.anchorKey,
        p_anchor_label: input.anchorLabel,
        p_body: input.body,
      }),
    },
    fetcher,
  );
}

export async function replyReviewThread(
  config: CloudPublicConfig,
  accessToken: string,
  threadId: string,
  body: string,
  fetcher: FetchPort = fetch,
): Promise<string> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/reply_review_thread",
    {
      method: "POST",
      body: JSON.stringify({ p_thread_id: threadId, p_body: body }),
    },
    fetcher,
  );
}

export async function setReviewThreadResolved(
  config: CloudPublicConfig,
  accessToken: string,
  threadId: string,
  resolved: boolean,
  fetcher: FetchPort = fetch,
): Promise<void> {
  await cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/set_review_thread_resolved",
    {
      method: "POST",
      body: JSON.stringify({ p_thread_id: threadId, p_resolved: resolved }),
    },
    fetcher,
  );
}

export async function markPageRevisionReviewed(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  snapshotId: string,
  pageId: string,
  fetcher: FetchPort = fetch,
): Promise<void> {
  await cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/mark_page_revision_reviewed",
    {
      method: "POST",
      body: JSON.stringify({
        p_target_project_id: cloudProjectId,
        p_snapshot_id: snapshotId,
        p_page_id: pageId,
      }),
    },
    fetcher,
  );
}

export async function exportCloudProject(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  fetcher: FetchPort = fetch,
): Promise<CloudProjectExport> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/export_cloud_project",
    {
      method: "POST",
      body: JSON.stringify({ p_target_project_id: cloudProjectId }),
    },
    fetcher,
  );
}

export async function deleteCloudProject(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  confirmation: string,
  fetcher: FetchPort = fetch,
): Promise<CloudProjectDeletionReceipt> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/delete_cloud_project",
    {
      method: "POST",
      body: JSON.stringify({
        p_target_project_id: cloudProjectId,
        p_confirmation: confirmation,
      }),
    },
    fetcher,
  );
}

export async function getWorkspaceStorageUsage(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  fetcher: FetchPort = fetch,
): Promise<CloudWorkspaceStorageUsage> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/get_workspace_storage_usage",
    {
      method: "POST",
      body: JSON.stringify({ p_target_project_id: cloudProjectId }),
    },
    fetcher,
  );
}

export async function deleteRetainedSnapshot(
  config: CloudPublicConfig,
  accessToken: string,
  cloudProjectId: string,
  snapshotId: string,
  fetcher: FetchPort = fetch,
): Promise<RetainedSnapshotDeletionResult> {
  return cloudRequest(
    config,
    accessToken,
    "/rest/v1/rpc/delete_retained_snapshot",
    {
      method: "POST",
      body: JSON.stringify({
        p_target_project_id: cloudProjectId,
        p_snapshot_id: snapshotId,
      }),
    },
    fetcher,
  );
}
