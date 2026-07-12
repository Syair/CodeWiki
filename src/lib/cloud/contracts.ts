export const CLOUD_SNAPSHOT_SCHEMA_VERSION = 1 as const;

export type CloudPublicConfig = {
  url: string;
  publishableKey: string;
};

export type CloudProjectSummary = {
  id: string;
  name: string;
  workspace_id: string;
};

export type CloudProjectMember = {
  invitationId: string | null;
  userId: string | null;
  email: string;
  role: "owner" | "administrator" | "editor" | "viewer";
  status: "pending" | "accepted";
};

export type CloudProjectInvitation = {
  id: string;
  cloudProjectId: string;
  projectName: string;
  role: "administrator" | "editor" | "viewer";
  status: "pending";
};

export type CloudProjectExport = {
  format: "codewiki-cloud-project-export";
  formatVersion: 1;
  exportedAt: string;
  project: {
    id: string;
    workspaceId: string;
    name: string;
    createdAt: string;
    currentSnapshotId: string | null;
  };
  snapshots: Array<{
    id: string;
    sourceRevision: OnePagePublication["sourceRevision"];
    wikiRevision: string;
    schemaVersion: number;
    createdAt: string;
    manifest: unknown;
    routingMap: { contentSha256: string | null; json: string | null };
    pages: Array<{
      id: string;
      slug: string;
      title: string;
      contentSha256: string;
      mdx: string;
    }>;
    assets: Array<{
      path: string;
      mediaType: string;
      contentSha256: string;
      byteLength: number;
      base64: string;
    }>;
  }>;
  collaboration: {
    members: Array<Record<string, unknown>>;
    invitations: Array<Record<string, unknown>>;
    reviewThreads: Array<Record<string, unknown>>;
    pageReviews: Array<Record<string, unknown>>;
  };
};

export type CloudProjectDeletionReceipt = {
  auditId: string;
  projectId: string;
  projectName: string;
  deletedAt: string;
  snapshotCount: number;
  pageCount: number;
  assetCount: number;
  reviewThreadCount: number;
  deletedOrphanBlobCount: number;
  status: "completed";
};

export type CloudWorkspaceStorageUsage = {
  workspaceId: string;
  usedBytes: number;
  pageBytes: number;
  assetBytes: number;
  routingBytes: number;
  snapshotCount: number;
  pageCount: number;
  assetCount: number;
  storageLimitBytes: number;
  snapshotLimit: number;
  warningPercent: number;
  warning: boolean;
  hardLimitReached: boolean;
};

export type RetainedSnapshotDeletionResult = CloudWorkspaceStorageUsage & {
  deletedSnapshotId: string;
  deletedOrphanBlobCount: number;
};

export type OnePagePublication = {
  sourceRevision: {
    repository: string;
    ref: string;
    commitSha: string;
  };
  wikiRevision: string;
  schemaVersion: typeof CLOUD_SNAPSHOT_SCHEMA_VERSION;
  page: {
    id: string;
    slug: string;
    title: string;
    mdx: string;
    contentSha256: string;
  };
};

export type PublishOnePageResult = {
  snapshotId: string;
  created: boolean;
};

export type CurrentCloudPage = {
  snapshot_id: string;
  page_id: string;
  slug: string;
  title: string;
  mdx: string;
  source_repository: string;
  source_ref: string;
  source_commit_sha: string;
  wiki_revision: string;
};

export type CompleteSnapshotPublication = {
  sourceRevision: OnePagePublication["sourceRevision"];
  wikiRevision: string;
  schemaVersion: typeof CLOUD_SNAPSHOT_SCHEMA_VERSION;
  manifestJson: string;
  pages: Array<{
    id: string;
    slug: string;
    title: string;
    mdx: string;
    contentSha256: string;
  }>;
  routingMap: { json: string; contentSha256: string };
  assets: Array<{
    path: string;
    mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
    byteLength: number;
    contentSha256: string;
    base64: string;
  }>;
};

export type PublishCompleteSnapshotResult = PublishOnePageResult & {
  insertedBlobs: number;
  reusedBlobs: number;
};

export type HostedWikiData = {
  snapshotId: string;
  isCurrent: boolean;
  isDefaultRef: boolean;
  sourceRefCurrent: boolean;
  publishedAt: string;
  sourceRevision: OnePagePublication["sourceRevision"];
  wikiRevision: string;
  page: {
    id: string;
    slug: string;
    title: string;
    mdx: string;
    contentSha256: string;
  };
  pages: Array<{
    id: string;
    slug: string;
    title: string;
    parent: string | null;
  }>;
  assets: Array<{
    path: string;
    mediaType: string;
    contentSha256: string;
    byteLength: number;
  }>;
  routingMap: RoutingMap;
};

export type CloudSnapshotSummary = {
  id: string;
  sourceRepository: string;
  sourceRef: string;
  sourceCommitSha: string;
  wikiRevision: string;
  publishedAt: string;
  isCurrent: boolean;
  isDefaultRef: boolean;
  firstPageId: string;
  firstPageSlug: string;
  pageCount: number;
  assetCount: number;
};

export type CloudProjectRef = {
  sourceRef: string;
  isDefault: boolean;
  currentSnapshotId: string | null;
  deleted: boolean;
  updatedAt: string;
  firstPageId: string | null;
  firstPageSlug: string | null;
};

export type CloudSnapshotAsset = {
  path: string;
  mediaType: string;
  contentSha256: string;
  base64: string;
};

export type ProjectSnapshotSearchResult = {
  snapshotId: string;
  wikiRevision: string;
  pageResults: Array<{
    pageId: string;
    slug: string;
    title: string;
    pageType: string;
    score: number;
    snippet: string;
  }>;
  capabilityResults: Array<{
    pageId: string;
    slug: string;
    pageTitle: string;
    purpose: string;
    symbol: string;
    path: string;
    reuseStatus: string;
    score: number;
  }>;
};

export type AuthorizedProjectsSearchResult = {
  pageResults: Array<ProjectSnapshotSearchResult["pageResults"][number] & {
    projectId: string;
    projectName: string;
    snapshotId: string;
    sourceRef: string;
    sourceCommitSha: string;
    wikiRevision: string;
  }>;
  capabilityResults: Array<ProjectSnapshotSearchResult["capabilityResults"][number] & {
    projectId: string;
    projectName: string;
    snapshotId: string;
    sourceRef: string;
    sourceCommitSha: string;
    wikiRevision: string;
    pageType: string;
  }>;
};

export type PageReviewThread = {
  id: string;
  snapshotId: string;
  pageId: string;
  pageContentSha256: string;
  anchorType: "page" | "heading" | "citation";
  anchorKey: string;
  anchorLabel: string;
  anchorMatches: boolean;
  isCurrentRevision: boolean;
  resolved: boolean;
  createdBy: string;
  createdAt: string;
  comments: Array<{
    id: string;
    body: string;
    authorId: string;
    authorEmail: string;
    createdAt: string;
  }>;
};

export type PageReviewState = {
  threads: PageReviewThread[];
  reviewedByMe: boolean;
  notifications: Array<{
    id: string;
    kind: "new_thread" | "reply" | "mention";
    message: string;
    threadId: string;
    createdAt: string;
  }>;
};
import type { RoutingMap } from "@/lib/wiki/routing-map";
