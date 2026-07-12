import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { splitPage } from "@/lib/drift/frontmatter";
import type { RoutingMap } from "@/lib/wiki/routing-map";
import { validateComponents } from "@/lib/wiki/validate";
import {
  CLOUD_SNAPSHOT_SCHEMA_VERSION,
  type CompleteSnapshotPublication,
} from "./contracts";

const MAX_ASSET_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_ASSET_BYTES = 25 * 1024 * 1024;

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Canonical JSON: recursively sorted object keys and stable array order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

export type PermittedAsset = {
  path: string;
  mediaType: CompleteSnapshotPublication["assets"][number]["mediaType"];
  bytes: Uint8Array;
};

function assetReferences(mdx: string): string[] {
  const found = new Set<string>();
  for (const match of mdx.matchAll(/<Screenshot\b[^>]*\bsrc=["']([^"']+)["']/g)) {
    found.add(match[1]);
  }
  for (const match of mdx.matchAll(/!\[[^\]]*\]\(([^\s)]+)(?:\s+["'][^"']*["'])?\)/g)) {
    found.add(match[1]);
  }
  return [...found].sort();
}

function imageMediaType(bytes: Uint8Array): PermittedAsset["mediaType"] | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  const ascii = Buffer.from(bytes.subarray(0, 12)).toString("ascii");
  if (ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a")) return "image/gif";
  if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") return "image/webp";
  return null;
}

export async function loadPermittedAssets(
  wikiDir: string,
  pages: Array<{ source: string }>,
): Promise<PermittedAsset[]> {
  const references = new Set(pages.flatMap((page) => assetReferences(page.source)));
  if (references.size === 0) return [];
  const root = await realpath(wikiDir);
  const assets: PermittedAsset[] = [];
  let total = 0;

  for (const requested of [...references].sort()) {
    if (
      !requested ||
      isAbsolute(requested) ||
      /^[a-z][a-z0-9+.-]*:/i.test(requested) ||
      requested.includes("?") ||
      requested.includes("#")
    ) {
      throw new Error(`Asset must be a local relative path: ${requested}`);
    }
    const candidate = await realpath(resolve(root, requested));
    const fromRoot = relative(root, candidate);
    if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
      throw new Error(`Asset escapes the configured wiki dir: ${requested}`);
    }
    const info = await stat(candidate);
    if (!info.isFile() || info.size > MAX_ASSET_BYTES) {
      throw new Error(`Asset is not a permitted file or exceeds 5 MiB: ${requested}`);
    }
    total += info.size;
    if (total > MAX_TOTAL_ASSET_BYTES) {
      throw new Error("Published assets exceed the 25 MiB snapshot limit");
    }
    const bytes = await readFile(candidate);
    const mediaType = imageMediaType(bytes);
    if (!mediaType) throw new Error(`Unsupported or invalid image asset: ${requested}`);
    assets.push({ path: fromRoot.replace(/\\/g, "/"), mediaType, bytes });
  }
  return assets;
}

export function buildCompleteSnapshotPublication(input: {
  pages: Array<{ slug: string; source: string }>;
  routingMap: RoutingMap;
  assets: PermittedAsset[];
  sourceRepository?: string;
  sourceRef: string;
  sourceCommitSha: string;
}): CompleteSnapshotPublication {
  if (!/^[0-9a-f]{7,64}$/.test(input.sourceCommitSha)) {
    throw new Error("A valid source commit SHA is required");
  }
  const pages = input.pages.map(({ slug, source }) => {
    const parsed = splitPage(source);
    if (!parsed?.frontmatter.id) {
      throw new Error(`Page ${slug} must have valid frontmatter and an immutable id`);
    }
    const components = validateComponents(source);
    if (!components.ok) throw new Error(`${slug}: ${components.errors.join("; ")}`);
    return {
      id: parsed.frontmatter.id,
      slug,
      title: parsed.frontmatter.title,
      mdx: source,
      contentSha256: sha256(source),
    };
  }).sort((a, b) => a.id.localeCompare(b.id));
  if (pages.length === 0) throw new Error("Complete snapshot requires at least one Page");

  const pageIds = pages.map((page) => page.id).sort();
  const mapIds = input.routingMap.pages.map((page) => page.id).sort();
  if (canonicalJson(pageIds) !== canonicalJson(mapIds)) {
    throw new Error("Routing map does not describe exactly the published Pages");
  }

  const routingMapJson = canonicalJson(input.routingMap);
  const routingMap = {
    json: routingMapJson,
    contentSha256: sha256(routingMapJson),
  };
  const assets = input.assets.map((asset) => ({
    path: asset.path.replace(/\\/g, "/"),
    mediaType: asset.mediaType,
    byteLength: asset.bytes.byteLength,
    contentSha256: sha256(asset.bytes),
    base64: Buffer.from(asset.bytes).toString("base64"),
  })).sort((a, b) => a.path.localeCompare(b.path));

  const manifest = {
    schemaVersion: CLOUD_SNAPSHOT_SCHEMA_VERSION,
    pages: pages.map(({ id, slug, title, contentSha256 }) => ({
      id, slug, title, contentSha256,
    })),
    routingMap: { contentSha256: routingMap.contentSha256 },
    assets: assets.map(({ path, mediaType, byteLength, contentSha256 }) => ({
      path, mediaType, byteLength, contentSha256,
    })),
  };
  const manifestJson = canonicalJson(manifest);

  return {
    sourceRevision: {
      repository: input.sourceRepository ?? "",
      ref: input.sourceRef,
      commitSha: input.sourceCommitSha,
    },
    wikiRevision: sha256(manifestJson),
    schemaVersion: CLOUD_SNAPSHOT_SCHEMA_VERSION,
    manifestJson,
    pages,
    routingMap,
    assets,
  };
}
