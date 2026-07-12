import { describe, expect, it, vi } from "vitest";
import {
  deleteCloudProject,
  deleteRetainedSnapshot,
  exportCloudProject,
  getWorkspaceStorageUsage,
  publishOnePage,
} from "./rpc";
import type { CloudPublicConfig, OnePagePublication } from "./contracts";

const config: CloudPublicConfig = {
  url: "https://cloud.example.test",
  publishableKey: "sb_publishable_public",
};

const publication: OnePagePublication = {
  sourceRevision: { repository: "", ref: "main", commitSha: "abc1234" },
  wikiRevision: "a".repeat(64),
  schemaVersion: 1,
  page: {
    id: "page-1",
    slug: "private-tracer",
    title: "Private tracer",
    mdx: "safe page",
    contentSha256: "b".repeat(64),
  },
};

describe("publishOnePage", () => {
  it("sends only the manifest Page and user-scoped bearer credential", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.headers).toMatchObject({
        apikey: config.publishableKey,
        authorization: "Bearer user-token",
      });
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).not.toHaveProperty("cwd");
      expect(body).not.toHaveProperty("wikiDir");
      expect(body.p_page_mdx).toBe("safe page");
      return new Response(JSON.stringify([{ snapshot_id: "snapshot-1", created: true }]), {
        status: 200,
      });
    });
    await expect(
      publishOnePage(config, "user-token", "project-1", publication, fetcher),
    ).resolves.toEqual({ snapshotId: "snapshot-1", created: true });
    expect(fetcher).toHaveBeenCalledOnce();
  });
});

describe("Cloud project exit RPCs", () => {
  it("exports through the owner-scoped RPC without local paths", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toEqual({ p_target_project_id: "project-1" });
      expect(body).not.toHaveProperty("sourceRoot");
      expect(body).not.toHaveProperty("wikiDir");
      return new Response(JSON.stringify({
        format: "codewiki-cloud-project-export",
        formatVersion: 1,
        exportedAt: "2026-07-12T00:00:00Z",
        project: {
          id: "project-1", workspaceId: "workspace-1", name: "Private tracer",
          createdAt: "2026-07-12T00:00:00Z", currentSnapshotId: null,
        },
        snapshots: [],
        collaboration: { members: [], invitations: [], reviewThreads: [], pageReviews: [] },
      }), { status: 200 });
    });

    await expect(
      exportCloudProject(config, "user-token", "project-1", fetcher),
    ).resolves.toMatchObject({ formatVersion: 1, snapshots: [] });
    expect(String(fetcher.mock.calls[0]?.[0]).endsWith("/rest/v1/rpc/export_cloud_project")).toBe(true);
  });

  it("passes the exact destructive confirmation to the audited delete RPC", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        p_target_project_id: "project-1",
        p_confirmation: "DELETE Private tracer",
      });
      return new Response(JSON.stringify({
        auditId: "audit-1", projectId: "project-1", projectName: "Private tracer",
        deletedAt: "2026-07-12T00:00:00Z", snapshotCount: 1, pageCount: 1,
        assetCount: 0, reviewThreadCount: 0, deletedOrphanBlobCount: 2,
        status: "completed",
      }), { status: 200 });
    });

    await expect(
      deleteCloudProject(
        config,
        "user-token",
        "project-1",
        "DELETE Private tracer",
        fetcher,
      ),
    ).resolves.toMatchObject({ auditId: "audit-1", status: "completed" });
    expect(String(fetcher.mock.calls[0]?.[0]).endsWith("/rest/v1/rpc/delete_cloud_project")).toBe(true);
  });
});

describe("workspace storage RPCs", () => {
  it("reads deduplicated usage and targets historical cleanup explicitly", async () => {
    const usage = {
      workspaceId: "workspace-1", usedBytes: 800, pageBytes: 300,
      assetBytes: 400, routingBytes: 100, snapshotCount: 2,
      pageCount: 2, assetCount: 2, storageLimitBytes: 1000,
      snapshotLimit: 100, warningPercent: 80, warning: true,
      hardLimitReached: false,
    };
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("get_workspace_storage_usage")) {
        expect(JSON.parse(String(init?.body))).toEqual({ p_target_project_id: "project-1" });
        return new Response(JSON.stringify(usage), { status: 200 });
      }
      expect(JSON.parse(String(init?.body))).toEqual({
        p_target_project_id: "project-1",
        p_snapshot_id: "snapshot-old",
      });
      return new Response(JSON.stringify({
        ...usage, usedBytes: 400, snapshotCount: 1,
        deletedSnapshotId: "snapshot-old", deletedOrphanBlobCount: 2,
      }), { status: 200 });
    });

    await expect(
      getWorkspaceStorageUsage(config, "user-token", "project-1", fetcher),
    ).resolves.toMatchObject({ usedBytes: 800, warning: true });
    await expect(
      deleteRetainedSnapshot(
        config, "user-token", "project-1", "snapshot-old", fetcher,
      ),
    ).resolves.toMatchObject({ usedBytes: 400, deletedSnapshotId: "snapshot-old" });
  });
});
