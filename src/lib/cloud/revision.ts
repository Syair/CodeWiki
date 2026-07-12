import { createHash } from "node:crypto";
import { splitPage } from "@/lib/drift/frontmatter";
import { validateComponents } from "@/lib/wiki/validate";
import {
  CLOUD_SNAPSHOT_SCHEMA_VERSION,
  type OnePagePublication,
} from "./contracts";

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function buildOnePagePublication(input: {
  slug: string;
  mdx: string;
  sourceRepository?: string;
  sourceRef: string;
  sourceCommitSha: string;
}): OnePagePublication {
  const parsed = splitPage(input.mdx);
  if (!parsed?.frontmatter.id) {
    throw new Error("Page must have valid frontmatter and an immutable id");
  }
  const components = validateComponents(input.mdx);
  if (!components.ok) throw new Error(components.errors.join("; "));
  if (!/^[0-9a-f]{7,64}$/.test(input.sourceCommitSha)) {
    throw new Error("A valid source commit SHA is required");
  }

  const contentSha256 = sha256(input.mdx);
  const manifest = JSON.stringify({
    schemaVersion: CLOUD_SNAPSHOT_SCHEMA_VERSION,
    pages: [
      {
        id: parsed.frontmatter.id,
        slug: input.slug,
        title: parsed.frontmatter.title,
        contentSha256,
      },
    ],
  });

  return {
    sourceRevision: {
      repository: input.sourceRepository ?? "",
      ref: input.sourceRef,
      commitSha: input.sourceCommitSha,
    },
    wikiRevision: sha256(manifest),
    schemaVersion: CLOUD_SNAPSHOT_SCHEMA_VERSION,
    page: {
      id: parsed.frontmatter.id,
      slug: input.slug,
      title: parsed.frontmatter.title,
      mdx: input.mdx,
      contentSha256,
    },
  };
}
