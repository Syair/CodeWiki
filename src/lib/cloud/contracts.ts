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
