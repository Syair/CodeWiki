import { describe, expect, it, vi } from "vitest";
import { publishOnePage } from "./rpc";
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
