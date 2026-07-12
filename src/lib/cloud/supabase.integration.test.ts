import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import type { CloudPublicConfig, OnePagePublication } from "./contracts";
import type { RoutingMap } from "@/lib/wiki/routing-map";
import { buildCompleteSnapshotPublication } from "./complete-snapshot";
import { buildOnePagePublication } from "./revision";
import {
  createPersonalCloudProject,
  getCurrentCloudPage,
  getHostedWiki,
  publishCompleteSnapshot,
  publishOnePage,
} from "./rpc";

const enabled = process.env.CODEWIKI_SUPABASE_INTEGRATION === "1";
const config: CloudPublicConfig = {
  url: process.env.CODEWIKI_CLOUD_URL ?? "",
  publishableKey: process.env.CODEWIKI_CLOUD_PUBLISHABLE_KEY ?? "",
};

const PAGE_MDX = "---\nid: page-private-tracer\ntitle: Private tracer\ntype: flow\ngenerated_at_sha: abc1234\nreferences: []\n---\n\nPrivate content.\n";
const publication: OnePagePublication = buildOnePagePublication({
  slug: "private-tracer",
  mdx: PAGE_MDX,
  sourceRepository: "github.com/example/private",
  sourceRef: "main",
  sourceCommitSha: "abc1234",
});

function routingMap(
  first: { slug: string; title: string } = {
    slug: "private-tracer",
    title: "Private tracer",
  },
): RoutingMap {
  return {
    version: 4,
    pages: [
      {
        id: "page-private-tracer", slug: first.slug,
        path: `${first.slug}.mdx`, url: `/wiki/${first.slug}--page-private-tracer`,
        title: first.title, type: "flow", parent: null, provenance: null,
        references: [], symbols: [], files: [], lines: [], capabilities: [],
      },
      {
        id: "page-second", slug: "second",
        path: "second.mdx", url: "/wiki/second--page-second",
        title: "Second", type: "flow", parent: null, provenance: null,
        references: [], symbols: [], files: [], lines: [], capabilities: [],
      },
    ],
    byFile: {}, bySymbol: {},
  };
}

async function signUp(email: string) {
  const client = createClient(config.url, config.publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await client.auth.signUp({
    email,
    password: "Tracer-password-123!",
  });
  if (error) throw error;
  if (!data.session) throw new Error("Local Auth did not return a session");
  return { client, token: data.session.access_token };
}

describe.skipIf(!enabled)("COD-75 Supabase integration", () => {
  it("publishes idempotently and isolates the private Page to its owner", async () => {
    const nonce = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const owner = await signUp(`owner-${nonce}@example.test`);
    const stranger = await signUp(`stranger-${nonce}@example.test`);
    const projectId = await createPersonalCloudProject(
      config,
      owner.token,
      "Private tracer",
    );

    const first = await publishOnePage(
      config,
      owner.token,
      projectId,
      publication,
    );
    const retry = await publishOnePage(
      config,
      owner.token,
      projectId,
      publication,
    );
    expect(first.created).toBe(true);
    expect(retry).toEqual({ snapshotId: first.snapshotId, created: false });

    const page = await getCurrentCloudPage(
      config,
      owner.token,
      projectId,
      "private-tracer",
    );
    expect(page).toMatchObject({
      snapshot_id: first.snapshotId,
      page_id: "page-private-tracer",
      source_commit_sha: "abc1234",
      wiki_revision: publication.wikiRevision,
    });

    await expect(
      getCurrentCloudPage(
        config,
        stranger.token,
        projectId,
        "private-tracer",
      ),
    ).rejects.toThrow(/project owner access required/i);
    await expect(
      getHostedWiki(
        config,
        stranger.token,
        projectId,
        "private-tracer--page-private-tracer",
      ),
    ).rejects.toThrow(/project owner access required/i);

    const { count: snapshotCount, error: snapshotError } = await owner.client
      .from("snapshots")
      .select("id", { count: "exact", head: true })
      .eq("cloud_project_id", projectId);
    expect(snapshotError).toBeNull();
    expect(snapshotCount).toBe(1);
  });

  it("rejects conflicting content for an existing immutable revision", async () => {
    const nonce = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const owner = await signUp(`conflict-${nonce}@example.test`);
    const projectId = await createPersonalCloudProject(
      config,
      owner.token,
      "Conflict tracer",
    );
    await publishOnePage(config, owner.token, projectId, publication);

    await expect(
      publishOnePage(config, owner.token, projectId, {
        ...publication,
        page: {
          ...publication.page,
          mdx: "different bytes under the same claimed revision",
          contentSha256: "c".repeat(64),
        },
      }),
    ).rejects.toThrow(/digest mismatch|immutable content/i);
  });

  it("finalizes a complete snapshot atomically and reuses unchanged blobs", async () => {
    const nonce = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const owner = await signUp(`complete-${nonce}@example.test`);
    const projectId = await createPersonalCloudProject(
      config,
      owner.token,
      "Complete tracer",
    );
    const complete = buildCompleteSnapshotPublication({
      pages: [
        { slug: "private-tracer", source: PAGE_MDX },
        {
          slug: "second",
          source: "---\nid: page-second\ntitle: Second\ntype: flow\ngenerated_at_sha: abc1234\nreferences: []\n---\n\nSecond Page.\n",
        },
      ],
      routingMap: routingMap(),
      assets: [],
      sourceRef: "main",
      sourceCommitSha: "abc1234",
    });

    const first = await publishCompleteSnapshot(
      config, owner.token, projectId, complete,
    );
    const retry = await publishCompleteSnapshot(
      config, owner.token, projectId, complete,
    );
    expect(first.created).toBe(true);
    expect(first.insertedBlobs + first.reusedBlobs).toBe(3);
    expect(retry).toEqual({
      snapshotId: first.snapshotId,
      created: false,
      insertedBlobs: 0,
      reusedBlobs: 3,
    });

    const nextSourceRevision = {
      ...complete,
      sourceRevision: { ...complete.sourceRevision, commitSha: "def5678" },
    };
    const next = await publishCompleteSnapshot(
      config, owner.token, projectId, nextSourceRevision,
    );
    expect(next).toMatchObject({ created: true, insertedBlobs: 0, reusedBlobs: 3 });

    const renamedMdx = PAGE_MDX
      .replace("title: Private tracer", "title: Renamed tracer")
      .replace("Private content.", "Renamed private content.");
    const renamed = buildCompleteSnapshotPublication({
      pages: [
        { slug: "renamed-tracer", source: renamedMdx },
        {
          slug: "second",
          source: "---\nid: page-second\ntitle: Second\ntype: flow\ngenerated_at_sha: abc1234\nreferences: []\n---\n\nSecond Page.\n",
        },
      ],
      routingMap: routingMap({ slug: "renamed-tracer", title: "Renamed tracer" }),
      assets: [],
      sourceRef: "main",
      sourceCommitSha: "cafe123",
    });
    await publishCompleteSnapshot(config, owner.token, projectId, renamed);
    const viaOldReadableSlug = await getHostedWiki(
      config,
      owner.token,
      projectId,
      "private-tracer--page-private-tracer",
    );
    expect(viaOldReadableSlug?.page).toMatchObject({
      id: "page-private-tracer",
      slug: "renamed-tracer",
      title: "Renamed tracer",
    });

    const beforeFailure = await getHostedWiki(
      config, owner.token, projectId, "page-private-tracer",
    );
    await expect(
      publishCompleteSnapshot(config, owner.token, projectId, {
        ...renamed,
        sourceRevision: { ...renamed.sourceRevision, commitSha: "fed9876" },
        pages: renamed.pages.map((page, index) =>
          index === 0 ? { ...page, mdx: `${page.mdx}\ncorrupt` } : page,
        ),
      }),
    ).rejects.toThrow(/digest mismatch/i);
    const afterFailure = await getHostedWiki(
      config, owner.token, projectId, "page-private-tracer",
    );
    expect(afterFailure?.snapshotId).toBe(beforeFailure?.snapshotId);
  });
});
