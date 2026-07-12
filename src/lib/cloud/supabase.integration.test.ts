import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import type { CloudPublicConfig, OnePagePublication } from "./contracts";
import type { RoutingMap } from "@/lib/wiki/routing-map";
import { buildCompleteSnapshotPublication } from "./complete-snapshot";
import { buildOnePagePublication } from "./revision";
import {
  acceptCloudProjectInvitation,
  archiveProjectRef,
  createReviewThread,
  createPersonalCloudProject,
  deleteCloudProject,
  deleteRetainedSnapshot,
  exportCloudProject,
  getCurrentCloudPage,
  getHostedWiki,
  getPageReviewState,
  getSnapshotAsset,
  getWorkspaceStorageUsage,
  inviteCloudProjectViewer,
  listCloudProjectMembers,
  listMyCloudProjectInvitations,
  listProjectRefs,
  listProjectSnapshots,
  markPageRevisionReviewed,
  publishCompleteSnapshot,
  publishOnePage,
  revokeCloudProjectMember,
  replyReviewThread,
  searchProjectSnapshot,
  searchAuthorizedProjects,
  setReviewThreadResolved,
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
        references: [], symbols: [], files: [], lines: [], capabilities: [{
          path: "src/auth.ts",
          symbol: "signIn",
          purpose: "authenticate a private session",
          status: "exported",
          body_hash: "body-hash",
          signature_hash: "signature-hash",
        }],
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
  if (!data.user) throw new Error("Local Auth did not return a user");
  return { client, token: data.session.access_token, userId: data.user.id };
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
    ).rejects.toThrow(/project membership required/i);
    await expect(
      getHostedWiki(
        config,
        stranger.token,
        projectId,
        "private-tracer--page-private-tracer",
      ),
    ).rejects.toThrow(/project membership required/i);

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
    const stranger = await signUp(`complete-stranger-${nonce}@example.test`);
    const projectId = await createPersonalCloudProject(
      config,
      owner.token,
      "Complete tracer",
    );
    const asset = {
      path: "images/pixel.png",
      mediaType: "image/png" as const,
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    };
    const complete = buildCompleteSnapshotPublication({
      pages: [
        { slug: "private-tracer", source: PAGE_MDX },
        {
          slug: "second",
          source: "---\nid: page-second\ntitle: Second\ntype: flow\ngenerated_at_sha: abc1234\nreferences: []\n---\n\nSecond Page.\n",
        },
      ],
      routingMap: routingMap(),
      assets: [asset],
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
    expect(first.insertedBlobs + first.reusedBlobs).toBe(4);
    expect(retry).toEqual({
      snapshotId: first.snapshotId,
      created: false,
      insertedBlobs: 0,
      reusedBlobs: 4,
    });
    await expect(listProjectSnapshots(config, owner.token, projectId)).resolves.toEqual([
      expect.objectContaining({ id: first.snapshotId, isCurrent: true, pageCount: 2 }),
    ]);

    const nextSourceRevision = {
      ...complete,
      sourceRevision: { ...complete.sourceRevision, commitSha: "def5678" },
    };
    const next = await publishCompleteSnapshot(
      config, owner.token, projectId, nextSourceRevision,
    );
    expect(next).toMatchObject({ created: true, insertedBlobs: 0, reusedBlobs: 4 });

    const renamedMdx = PAGE_MDX
      .replace("title: Private tracer", "title: Renamed tracer")
      .replace("Private content.", "Completely renamed body.");
    const renamed = buildCompleteSnapshotPublication({
      pages: [
        { slug: "renamed-tracer", source: renamedMdx },
        {
          slug: "second",
          source: "---\nid: page-second\ntitle: Second\ntype: flow\ngenerated_at_sha: abc1234\nreferences: []\n---\n\nSecond Page.\n",
        },
      ],
      routingMap: routingMap({ slug: "renamed-tracer", title: "Renamed tracer" }),
      assets: [asset],
      sourceRef: "main",
      sourceCommitSha: "cafe123",
    });
    const renamedResult = await publishCompleteSnapshot(config, owner.token, projectId, renamed);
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
    expect(viaOldReadableSlug).toMatchObject({ snapshotId: renamedResult.snapshotId, isCurrent: true });
    const historical = await getHostedWiki(
      config, owner.token, projectId,
      "private-tracer--page-private-tracer", first.snapshotId,
    );
    expect(historical).toMatchObject({
      snapshotId: first.snapshotId,
      isCurrent: false,
      page: { title: "Private tracer", mdx: PAGE_MDX },
    });
    const history = await listProjectSnapshots(config, owner.token, projectId);
    expect(history).toHaveLength(3);
    expect(history[0]).toMatchObject({
      id: renamedResult.snapshotId,
      isCurrent: true,
      sourceCommitSha: "cafe123",
      pageCount: 2,
      assetCount: 1,
    });
    await expect(
      getSnapshotAsset(
        config, owner.token, projectId, first.snapshotId, "images/pixel.png",
      ),
    ).resolves.toMatchObject({
      path: "images/pixel.png",
      mediaType: "image/png",
      base64: "iVBORw0KGgo=",
    });
    await expect(
      searchProjectSnapshot(
        config, owner.token, projectId, renamedResult.snapshotId, "Renamed tracer",
      ),
    ).resolves.toMatchObject({
      snapshotId: renamedResult.snapshotId,
      pageResults: [expect.objectContaining({ title: "Renamed tracer" })],
    });
    await expect(
      searchProjectSnapshot(
        config, owner.token, projectId, renamedResult.snapshotId, "Private content",
      ),
    ).resolves.toMatchObject({ pageResults: [] });
    await expect(
      searchProjectSnapshot(
        config, owner.token, projectId, first.snapshotId, "Private content",
      ),
    ).resolves.toMatchObject({
      snapshotId: first.snapshotId,
      pageResults: [expect.objectContaining({ title: "Private tracer" })],
    });
    await expect(
      searchProjectSnapshot(
        config, owner.token, projectId, renamedResult.snapshotId, "authenticate",
      ),
    ).resolves.toMatchObject({
      capabilityResults: [expect.objectContaining({
        purpose: "authenticate a private session",
        symbol: "signIn",
        path: "src/auth.ts",
        reuseStatus: "exported",
        pageTitle: "Renamed tracer",
      })],
    });
    await expect(
      searchProjectSnapshot(
        config, stranger.token, projectId, renamedResult.snapshotId, "authenticate",
      ),
    ).rejects.toThrow(/project membership required/i);
    expect(history.filter((entry) => entry.isCurrent)).toHaveLength(1);
    await expect(
      listProjectSnapshots(config, stranger.token, projectId),
    ).rejects.toThrow(/project membership required/i);
    await expect(
      getHostedWiki(
        config, stranger.token, projectId,
        "page-private-tracer", first.snapshotId,
      ),
    ).rejects.toThrow(/project membership required/i);
    await expect(
      getSnapshotAsset(
        config, stranger.token, projectId, first.snapshotId, "images/pixel.png",
      ),
    ).rejects.toThrow(/project membership required/i);

    const [mainConcurrent, featureConcurrent] = await Promise.all([
      publishCompleteSnapshot(config, owner.token, projectId, {
        ...renamed,
        sourceRevision: { ...renamed.sourceRevision, ref: "main", commitSha: "aaa1111" },
      }),
      publishCompleteSnapshot(config, owner.token, projectId, {
        ...renamed,
        sourceRevision: {
          ...renamed.sourceRevision,
          ref: "refs/heads/feature/search",
          commitSha: "bbb2222",
        },
      }),
    ]);
    const refs = await listProjectRefs(config, owner.token, projectId);
    expect(refs).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sourceRef: "main",
        isDefault: true,
        currentSnapshotId: mainConcurrent.snapshotId,
        deleted: false,
      }),
      expect.objectContaining({
        sourceRef: "feature/search",
        isDefault: false,
        currentSnapshotId: featureConcurrent.snapshotId,
        deleted: false,
      }),
    ]));
    await expect(
      getHostedWiki(config, owner.token, projectId, "page-private-tracer"),
    ).resolves.toMatchObject({
      snapshotId: mainConcurrent.snapshotId,
      isCurrent: true,
      isDefaultRef: true,
      sourceRevision: { ref: "main" },
    });
    await expect(
      getHostedWiki(
        config, owner.token, projectId,
        "page-private-tracer", featureConcurrent.snapshotId,
      ),
    ).resolves.toMatchObject({
      snapshotId: featureConcurrent.snapshotId,
      isCurrent: true,
      isDefaultRef: false,
      sourceRefCurrent: true,
      sourceRevision: { ref: "feature/search" },
    });
    await archiveProjectRef(config, owner.token, projectId, "feature/search");
    await expect(
      listProjectRefs(config, owner.token, projectId),
    ).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({
        sourceRef: "feature/search",
        currentSnapshotId: null,
        deleted: true,
      }),
    ]));
    await expect(
      getHostedWiki(
        config, owner.token, projectId,
        "page-private-tracer", featureConcurrent.snapshotId,
      ),
    ).resolves.toMatchObject({
      snapshotId: featureConcurrent.snapshotId,
      isCurrent: false,
      isDefaultRef: false,
      sourceRefCurrent: false,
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

  it("grants one invited viewer only the intended project and revokes immediately", async () => {
    const nonce = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const owner = await signUp(`membership-owner-${nonce}@example.test`);
    const viewerEmail = `membership-viewer-${nonce}@example.test`;
    const viewer = await signUp(viewerEmail);
    const impostor = await signUp(`membership-impostor-${nonce}@example.test`);
    const intendedProject = await createPersonalCloudProject(
      config,
      owner.token,
      "Intended private project",
    );
    const otherProject = await createPersonalCloudProject(
      config,
      owner.token,
      "Other private project",
    );
    await publishOnePage(config, owner.token, intendedProject, publication);
    await publishOnePage(config, owner.token, otherProject, publication);

    const invitationId = await inviteCloudProjectViewer(
      config,
      owner.token,
      intendedProject,
      viewerEmail.toUpperCase(),
    );
    for (const table of [
      "cloud_projects",
      "snapshots",
      "snapshot_pages",
      "snapshot_assets",
    ]) {
      const { data, error } = await viewer.client.from(table).select("*");
      expect(error, `${table} should be RLS-readable but tenant-empty`).toBeNull();
      expect(data, `${table} leaked before invitation acceptance`).toEqual([]);
    }
    await expect(
      getHostedWiki(
        config,
        viewer.token,
        intendedProject,
        "private-tracer",
      ),
    ).rejects.toThrow(/project membership required/i);
    await expect(
      acceptCloudProjectInvitation(
        config,
        impostor.token,
        invitationId,
      ),
    ).rejects.toThrow(/pending invitation for this account not found/i);

    await expect(
      listMyCloudProjectInvitations(config, viewer.token),
    ).resolves.toEqual([
      expect.objectContaining({
        id: invitationId,
        cloudProjectId: intendedProject,
        role: "viewer",
        status: "pending",
      }),
    ]);
    await expect(
      acceptCloudProjectInvitation(config, viewer.token, invitationId),
    ).resolves.toBe(intendedProject);
    await expect(
      getHostedWiki(
        config,
        viewer.token,
        intendedProject,
        "private-tracer",
      ),
    ).resolves.toMatchObject({
      page: { id: "page-private-tracer" },
    });
    await expect(
      getHostedWiki(config, viewer.token, otherProject, "private-tracer"),
    ).rejects.toThrow(/project membership required/i);

    const { data: visibleProjects, error: visibleProjectsError } =
      await viewer.client.from("cloud_projects").select("id");
    expect(visibleProjectsError).toBeNull();
    expect(visibleProjects).toEqual([{ id: intendedProject }]);
    await expect(
      listCloudProjectMembers(config, owner.token, intendedProject),
    ).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({
        userId: viewer.userId,
        email: viewerEmail,
        role: "viewer",
        status: "accepted",
      }),
    ]));
    await expect(
      inviteCloudProjectViewer(
        config,
        owner.token,
        intendedProject,
        viewerEmail,
      ),
    ).rejects.toThrow(/already a project member/i);

    await revokeCloudProjectMember(
      config,
      owner.token,
      intendedProject,
      viewer.userId,
    );
    await expect(
      getHostedWiki(
        config,
        viewer.token,
        intendedProject,
        "private-tracer",
      ),
    ).rejects.toThrow(/project membership required/i);
    const { data: projectsAfterRevoke, error: projectsAfterRevokeError } =
      await viewer.client.from("cloud_projects").select("id");
    expect(projectsAfterRevokeError).toBeNull();
    expect(projectsAfterRevoke).toEqual([]);
  });

  it("keeps anchored review context across revisions and isolates collaboration state", async () => {
    const nonce = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const owner = await signUp(`review-owner-${nonce}@example.test`);
    const viewerEmail = `review-viewer-${nonce}@example.test`;
    const viewer = await signUp(viewerEmail);
    const stranger = await signUp(`review-stranger-${nonce}@example.test`);
    const projectId = await createPersonalCloudProject(
      config,
      owner.token,
      "Review tracer",
    );
    const reviewMdx = PAGE_MDX.replace(
      "Private content.",
      "# Sign in flow\n\n<Citation path=\"src/auth.ts\" symbol=\"signIn\" />\n\nPrivate content.",
    );
    const reviewPublication = buildOnePagePublication({
      slug: "private-tracer",
      mdx: reviewMdx,
      sourceRef: "main",
      sourceCommitSha: "abc1234",
    });
    const first = await publishOnePage(
      config,
      owner.token,
      projectId,
      reviewPublication,
    );
    const invitationId = await inviteCloudProjectViewer(
      config,
      owner.token,
      projectId,
      viewerEmail,
    );
    await acceptCloudProjectInvitation(config, viewer.token, invitationId);

    const threadId = await createReviewThread(config, viewer.token, {
      cloudProjectId: projectId,
      snapshotId: first.snapshotId,
      pageId: "page-private-tracer",
      anchorType: "heading",
      anchorKey: "sign-in-flow",
      anchorLabel: "Sign in flow",
      body: "Can we clarify the failure path?",
    });
    const ownerState = await getPageReviewState(
      config,
      owner.token,
      projectId,
      first.snapshotId,
      "page-private-tracer",
    );
    expect(ownerState).toMatchObject({
      threads: [expect.objectContaining({
        id: threadId,
        anchorMatches: true,
        isCurrentRevision: true,
        resolved: false,
      })],
      notifications: [expect.objectContaining({ kind: "new_thread" })],
    });

    await replyReviewThread(
      config,
      owner.token,
      threadId,
      `Updated the explanation. @${viewerEmail}`,
    );
    const viewerState = await getPageReviewState(
      config,
      viewer.token,
      projectId,
      first.snapshotId,
      "page-private-tracer",
    );
    expect(viewerState.threads[0]?.comments).toHaveLength(2);
    expect(viewerState.notifications).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "mention", threadId }),
    ]));

    await setReviewThreadResolved(config, viewer.token, threadId, true);
    await setReviewThreadResolved(config, viewer.token, threadId, false);
    await markPageRevisionReviewed(
      config,
      viewer.token,
      projectId,
      first.snapshotId,
      "page-private-tracer",
    );
    await expect(
      getPageReviewState(
        config,
        viewer.token,
        projectId,
        first.snapshotId,
        "page-private-tracer",
      ),
    ).resolves.toMatchObject({ reviewedByMe: true });
    await expect(
      getPageReviewState(
        config,
        stranger.token,
        projectId,
        first.snapshotId,
        "page-private-tracer",
      ),
    ).rejects.toThrow(/project membership required/i);

    const changedMdx = reviewMdx.replace(
      "# Sign in flow",
      "# Authentication lifecycle",
    );
    const changed = await publishOnePage(
      config,
      owner.token,
      projectId,
      buildOnePagePublication({
        slug: "private-tracer",
        mdx: changedMdx,
        sourceRef: "main",
        sourceCommitSha: "def5678",
      }),
    );
    const changedState = await getPageReviewState(
      config,
      viewer.token,
      projectId,
      changed.snapshotId,
      "page-private-tracer",
    );
    expect(changedState).toMatchObject({
      reviewedByMe: false,
      threads: [expect.objectContaining({
        id: threadId,
        anchorMatches: false,
        isCurrentRevision: false,
        comments: expect.arrayContaining([
          expect.objectContaining({ body: "Can we clarify the failure path?" }),
        ]),
      })],
    });
  });

  it("searches only authorized projects across two workspaces and reacts to revocation", async () => {
    const nonce = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const owner = await signUp(`global-owner-${nonce}@example.test`);
    const viewerEmail = `global-viewer-${nonce}@example.test`;
    const viewer = await signUp(viewerEmail);
    const firstProject = await createPersonalCloudProject(config, owner.token, "Alpha workspace");
    const secondProject = await createPersonalCloudProject(config, owner.token, "Beta workspace");
    const hiddenProject = await createPersonalCloudProject(config, owner.token, "Hidden workspace");

    const makePublication = (
      id: string,
      slug: string,
      title: string,
      type: "overview" | "flow",
      commitSha: string,
    ) => buildCompleteSnapshotPublication({
      pages: [{
        slug,
        source: `---\nid: ${id}\ntitle: ${title}\ntype: ${type}\ngenerated_at_sha: ${commitSha}\nreferences: []\n---\n\nOverlapping needle documentation.`,
      }],
      routingMap: {
        version: 4,
        pages: [{
          id, slug, path: `${slug}.mdx`, url: `/wiki/${slug}--${id}`,
          title, type, parent: null, provenance: null, references: [],
          symbols: [], files: [], lines: [], capabilities: [{
            path: `src/${slug}.ts`, symbol: `${slug}Capability`,
            purpose: "shared intent for authorized search", status: "exported",
            body_hash: `body-${id}`, signature_hash: `signature-${id}`,
          }],
        }],
        byFile: {}, bySymbol: {},
      },
      assets: [], sourceRef: "main", sourceCommitSha: commitSha,
    });
    const [firstSnapshot, secondSnapshot] = await Promise.all([
      publishCompleteSnapshot(config, owner.token, firstProject, makePublication("alpha-page", "alpha", "Alpha needle", "overview", "abc1111")),
      publishCompleteSnapshot(config, owner.token, secondProject, makePublication("beta-page", "beta", "Beta needle", "flow", "abc2222")),
      publishCompleteSnapshot(config, owner.token, hiddenProject, makePublication("hidden-page", "hidden", "Hidden needle", "overview", "abc3333")),
    ]);
    const [firstInvitation, secondInvitation] = await Promise.all([
      inviteCloudProjectViewer(config, owner.token, firstProject, viewerEmail),
      inviteCloudProjectViewer(config, owner.token, secondProject, viewerEmail),
    ]);
    await acceptCloudProjectInvitation(config, viewer.token, firstInvitation);
    await acceptCloudProjectInvitation(config, viewer.token, secondInvitation);

    const pages = await searchAuthorizedProjects(
      config, viewer.token, "overlapping needle",
    );
    expect(pages.pageResults).toHaveLength(2);
    expect(pages.pageResults.map((result) => result.projectId).sort()).toEqual(
      [firstProject, secondProject].sort(),
    );
    expect(pages.pageResults).toEqual(expect.arrayContaining([
      expect.objectContaining({
        projectId: firstProject,
        snapshotId: firstSnapshot.snapshotId,
        sourceRef: "main",
        sourceCommitSha: "abc1111",
        pageType: "overview",
      }),
      expect.objectContaining({
        projectId: secondProject,
        snapshotId: secondSnapshot.snapshotId,
        pageType: "flow",
      }),
    ]));
    await expect(
      searchAuthorizedProjects(config, viewer.token, "needle", { projectId: firstProject }),
    ).resolves.toMatchObject({
      pageResults: [expect.objectContaining({ projectId: firstProject })],
    });
    await expect(
      searchAuthorizedProjects(config, viewer.token, "needle", { pageType: "overview" }),
    ).resolves.toMatchObject({
      pageResults: [expect.objectContaining({ projectId: firstProject, pageType: "overview" })],
    });
    const capabilities = await searchAuthorizedProjects(
      config, viewer.token, "shared intent",
    );
    expect(capabilities.capabilityResults).toHaveLength(2);
    expect(capabilities.capabilityResults.every((result) => result.projectId !== hiddenProject)).toBe(true);

    await revokeCloudProjectMember(
      config, owner.token, secondProject, viewer.userId,
    );
    const afterRevoke = await searchAuthorizedProjects(
      config, viewer.token, "overlapping needle",
    );
    expect(afterRevoke.pageResults).toEqual([
      expect.objectContaining({ projectId: firstProject }),
    ]);
  });

  it("exports the complete owner exit package and deletes only the confirmed project", async () => {
    const nonce = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const owner = await signUp(`exit-owner-${nonce}@example.test`);
    const viewerEmail = `exit-viewer-${nonce}@example.test`;
    const viewer = await signUp(viewerEmail);
    const projectName = "Exit tracer";
    const projectId = await createPersonalCloudProject(config, owner.token, projectName);
    const survivorId = await createPersonalCloudProject(config, owner.token, "Shared blob survivor");
    const complete = buildCompleteSnapshotPublication({
      pages: [{ slug: "private-tracer", source: PAGE_MDX }],
      routingMap: {
        version: 4,
        pages: [{
          id: "page-private-tracer", slug: "private-tracer",
          path: "private-tracer.mdx",
          url: "/wiki/private-tracer--page-private-tracer",
          title: "Private tracer", type: "flow", parent: null,
          provenance: null, references: [], symbols: [], files: [], lines: [],
          capabilities: [],
        }],
        byFile: {}, bySymbol: {},
      },
      assets: [{
        path: "images/export.png",
        mediaType: "image/png",
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      }],
      sourceRef: "main",
      sourceCommitSha: "abc1234",
    });
    const [published] = await Promise.all([
      publishCompleteSnapshot(config, owner.token, projectId, complete),
      publishCompleteSnapshot(config, owner.token, survivorId, complete),
    ]);
    const invitationId = await inviteCloudProjectViewer(
      config, owner.token, projectId, viewerEmail,
    );
    await acceptCloudProjectInvitation(config, viewer.token, invitationId);
    const threadId = await createReviewThread(config, viewer.token, {
      cloudProjectId: projectId,
      snapshotId: published.snapshotId,
      pageId: "page-private-tracer",
      anchorType: "page",
      anchorKey: "page-private-tracer",
      anchorLabel: "Private tracer",
      body: "Preserve this review in the export.",
    });
    await Promise.all([
      replyReviewThread(config, owner.token, threadId, "Reply is portable too."),
      markPageRevisionReviewed(
        config, viewer.token, projectId, published.snapshotId, "page-private-tracer",
      ),
    ]);

    await expect(
      exportCloudProject(config, viewer.token, projectId),
    ).rejects.toThrow(/owner access required/i);
    const exported = await exportCloudProject(config, owner.token, projectId);
    expect(exported).toMatchObject({
      format: "codewiki-cloud-project-export",
      formatVersion: 1,
      project: { id: projectId, name: projectName },
    });
    expect(exported.snapshots).toHaveLength(1);
    expect(exported.snapshots[0]).toMatchObject({
      id: published.snapshotId,
      sourceRevision: { ref: "main", commitSha: "abc1234" },
      wikiRevision: complete.wikiRevision,
    });
    expect(exported.snapshots[0]?.pages[0]).toMatchObject({
      id: "page-private-tracer",
      mdx: expect.stringContaining("Private content."),
    });
    expect(exported.snapshots[0]?.assets[0]).toMatchObject({
      path: "images/export.png",
      base64: "iVBORw0KGgo=",
    });
    expect(exported.collaboration.members).toEqual(
      expect.arrayContaining([expect.objectContaining({ email: viewerEmail })]),
    );
    expect(exported.collaboration.invitations).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: invitationId })]),
    );
    expect(exported.collaboration.reviewThreads[0]).toMatchObject({
      id: threadId,
      comments: expect.arrayContaining([
        expect.objectContaining({ body: "Preserve this review in the export." }),
        expect.objectContaining({ body: "Reply is portable too." }),
      ]),
    });
    expect(exported.collaboration.pageReviews[0]).toMatchObject({
      userId: viewer.userId,
    });
    expect(JSON.stringify(exported)).not.toContain("wikiDir");
    expect(JSON.stringify(exported)).not.toContain("sourceRoot");

    await expect(
      deleteCloudProject(config, viewer.token, projectId, `DELETE ${projectName}`),
    ).rejects.toThrow(/owner access required/i);
    await expect(
      deleteCloudProject(config, owner.token, projectId, "DELETE wrong project"),
    ).rejects.toThrow(/type DELETE Exit tracer/i);

    const receipt = await deleteCloudProject(
      config, owner.token, projectId, `DELETE ${projectName}`,
    );
    expect(receipt).toMatchObject({
      projectId,
      projectName,
      snapshotCount: 1,
      pageCount: 1,
      assetCount: 1,
      reviewThreadCount: 1,
      status: "completed",
    });
    const { data: audit, error: auditError } = await owner.client.rpc(
      "get_cloud_project_deletion_audit",
      { p_audit_id: receipt.auditId },
    );
    expect(auditError).toBeNull();
    expect(audit).toMatchObject({ auditId: receipt.auditId, status: "completed" });
    await expect(
      getHostedWiki(config, viewer.token, projectId, "private-tracer--page-private-tracer"),
    ).resolves.toBeNull();
    await expect(
      getHostedWiki(config, owner.token, survivorId, "private-tracer--page-private-tracer"),
    ).resolves.toMatchObject({ page: { id: "page-private-tracer" } });
    await expect(
      createPersonalCloudProject(config, owner.token, "Replacement Cloud project"),
    ).resolves.toMatch(/[0-9a-f-]{36}/);
  });

  it("meters deduplicated workspace storage and rolls back over-quota publications", async () => {
    const nonce = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const owner = await signUp(`quota-owner-${nonce}@example.test`);
    const stranger = await signUp(`quota-stranger-${nonce}@example.test`);
    const projectId = await createPersonalCloudProject(config, owner.token, "Quota tracer");
    const pngBytes = (size: number, fill: number) => {
      const bytes = new Uint8Array(size).fill(fill);
      bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      return bytes;
    };
    const quotaPublication = (
      commitSha: string,
      assetPath: string,
      assetSize: number,
      fill: number,
    ) => buildCompleteSnapshotPublication({
      pages: [{
        slug: "private-tracer",
        source: PAGE_MDX.replace("abc1234", commitSha).replace(
          "Private content.", `Private quota content ${commitSha}.`,
        ),
      }],
      routingMap: {
        ...routingMap(),
        pages: routingMap().pages.slice(0, 1),
      },
      assets: [{
        path: assetPath,
        mediaType: "image/png",
        bytes: pngBytes(assetSize, fill),
      }],
      sourceRef: "main",
      sourceCommitSha: commitSha,
    });
    const firstPublication = quotaPublication("aaa1111", "images/first.png", 430_000, 1);
    const secondPublication = quotaPublication("bbb2222", "images/second.png", 430_000, 2);
    const first = await publishCompleteSnapshot(
      config, owner.token, projectId, firstPublication,
    );
    const second = await publishCompleteSnapshot(
      config, owner.token, projectId, secondPublication,
    );
    const beforeRetry = await getWorkspaceStorageUsage(
      config, owner.token, projectId,
    );
    expect(beforeRetry).toMatchObject({
      snapshotCount: 2,
      assetCount: 2,
      warning: true,
      hardLimitReached: false,
      storageLimitBytes: 1_048_576,
    });
    expect(beforeRetry.usedBytes).toBeGreaterThanOrEqual(860_000);
    await expect(
      getWorkspaceStorageUsage(config, stranger.token, projectId),
    ).rejects.toThrow(/owner access required/i);

    const retry = await publishCompleteSnapshot(
      config, owner.token, projectId, secondPublication,
    );
    expect(retry).toMatchObject({ snapshotId: second.snapshotId, created: false });
    await expect(
      getWorkspaceStorageUsage(config, owner.token, projectId),
    ).resolves.toMatchObject({
      usedBytes: beforeRetry.usedBytes,
      snapshotCount: beforeRetry.snapshotCount,
    });

    const overLimit = quotaPublication("ccc3333", "images/third.png", 200_000, 3);
    await expect(
      publishCompleteSnapshot(config, owner.token, projectId, overLimit),
    ).rejects.toThrow(/workspace storage quota exceeded/i);
    await expect(listProjectSnapshots(config, owner.token, projectId)).resolves.toEqual([
      expect.objectContaining({ id: second.snapshotId, isCurrent: true }),
      expect.objectContaining({ id: first.snapshotId, isCurrent: false }),
    ]);
    await expect(
      deleteRetainedSnapshot(config, owner.token, projectId, second.snapshotId),
    ).rejects.toThrow(/current snapshot cannot be deleted/i);
    const cleaned = await deleteRetainedSnapshot(
      config, owner.token, projectId, first.snapshotId,
    );
    expect(cleaned).toMatchObject({
      deletedSnapshotId: first.snapshotId,
      snapshotCount: 1,
      assetCount: 1,
      warning: false,
    });
    expect(cleaned.usedBytes).toBeLessThan(beforeRetry.usedBytes);
    expect(cleaned.deletedOrphanBlobCount).toBeGreaterThan(0);
  });
});
