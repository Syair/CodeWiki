import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import type { CloudPublicConfig, OnePagePublication } from "./contracts";
import {
  createPersonalCloudProject,
  getCurrentCloudPage,
  publishOnePage,
} from "./rpc";

const enabled = process.env.CODEWIKI_SUPABASE_INTEGRATION === "1";
const config: CloudPublicConfig = {
  url: process.env.CODEWIKI_CLOUD_URL ?? "",
  publishableKey: process.env.CODEWIKI_CLOUD_PUBLISHABLE_KEY ?? "",
};

const publication: OnePagePublication = {
  sourceRevision: {
    repository: "github.com/example/private",
    ref: "main",
    commitSha: "abc1234",
  },
  wikiRevision: "a".repeat(64),
  schemaVersion: 1,
  page: {
    id: "page-private-tracer",
    slug: "private-tracer",
    title: "Private tracer",
    mdx: "---\nid: page-private-tracer\ntitle: Private tracer\ntype: flow\ngenerated_at_sha: abc1234\nreferences: []\n---\n\nPrivate content.\n",
    contentSha256: "b".repeat(64),
  },
};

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
      wiki_revision: "a".repeat(64),
    });

    await expect(
      getCurrentCloudPage(
        config,
        stranger.token,
        projectId,
        "private-tracer",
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
    ).rejects.toThrow(/immutable content/i);
  });
});
