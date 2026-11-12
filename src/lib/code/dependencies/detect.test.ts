import { describe, expect, it } from "vitest";
import { detectDependencies } from "./detect";

/** Detect over an in-memory repository: path → content. */
function detect(repo: Record<string, string>, resolution = {}) {
  return detectDependencies({
    files: Object.keys(repo),
    read: async (path) => {
      const content = repo[path];
      if (content === undefined) throw new Error(`no such file: ${path}`);
      return content;
    },
    resolution,
  });
}

const ids = (detection: Awaited<ReturnType<typeof detect>>) =>
  detection.dependencies.map((dependency) => dependency.identity.id);

const unidentified = (detection: Awaited<ReturnType<typeof detect>>) =>
  detection.unidentified.map((entry) => `${entry.ecosystem}:${entry.name}`);

describe("detectDependencies", () => {
  it("joins a manifest declaration and an import under one identity", async () => {
    const detection = await detect({
      "package.json": `{\n  "dependencies": {\n    "stripe": "^14.0.0"\n  }\n}`,
      "src/billing.ts": `import Stripe from "stripe";\nexport const stripe = new Stripe("");`,
    });
    expect(detection.dependencies).toEqual([
      {
        identity: { id: "stripe", name: "Stripe", kind: "service" },
        evidence: [
          { path: "package.json", line: 3, source: "manifest", ecosystem: "npm", package: "stripe" },
          { path: "src/billing.ts", source: "reference", ecosystem: "npm", package: "stripe" },
        ],
      },
    ]);
    expect(detection.scanned).toEqual({ manifests: 1, sources: 1 });
  });

  it("keeps a package the table does not list apart from the dependencies", async () => {
    const detection = await detect({
      "package.json": `{ "dependencies": { "lodash": "^4" }, "devDependencies": { "vitest": "^2" } }`,
      "src/a.ts": `import { chunk } from "lodash/fp";`,
    });
    expect(ids(detection)).toEqual([]);
    expect(unidentified(detection)).toEqual(["npm:lodash", "npm:vitest"]);
    expect(detection.unidentified[0].evidence.map((e) => e.source)).toEqual(["manifest", "reference"]);
    expect(detection.unidentified[1].evidence[0].dev).toBe(true);
  });

  it("does not report the repository's own code as a package", async () => {
    const detection = await detect(
      {
        "package.json": `{ "name": "root", "dependencies": { "@acme/shared": "^1" } }`,
        "packages/shared/package.json": `{ "name": "@acme/shared" }`,
        "packages/shared/index.ts": `export const shared = 1;`,
        "src/lib/db.ts": `export const db = 1;`,
        "src/app.ts": [
          `import { db } from "@/lib/db";`,
          `import { shared } from "@acme/shared";`,
          `import { missing } from "@/lib/missing";`,
          `import { readFile } from "node:fs/promises";`,
          `import path from "path";`,
          `import styles from "~/styles";`,
        ].join("\n"),
      },
    );
    expect(ids(detection)).toEqual([]);
    expect(unidentified(detection)).toEqual([]);
  });

  it("honours the repository's own path aliases", async () => {
    const repo = {
      "app/redis.ts": `export const local = 1;`,
      "app/main.ts": `import { local } from "redis";`,
    };
    expect(ids(await detect(repo))).toEqual(["redis"]);
    expect(ids(await detect(repo, { paths: { redis: ["app/redis"] } }))).toEqual([]);
  });

  it("ignores imports in tests and vendored trees", async () => {
    const detection = await detect({
      "src/pay.test.ts": `import Stripe from "stripe";`,
      "vendor/sdk/index.js": `const pg = require("pg");`,
      "vendor/sdk/package.json": `{ "dependencies": { "pg": "^8" } }`,
    });
    expect(ids(detection)).toEqual([]);
    expect(detection.scanned).toEqual({ manifests: 0, sources: 0 });
  });

  it("reads Python imports, skipping the standard library and the repository's own modules", async () => {
    const detection = await detect({
      "pyproject.toml": `[project]\nname = "jobs"\ndependencies = [\n  "google-cloud-storage",\n  "requests",\n]`,
      "jobs/__init__.py": ``,
      "jobs/settings.py": `BUCKET = "x"`,
      "jobs/upload.py": [
        `import os`,
        `import sqlite3`,
        `import requests`,
        `from google.cloud import storage`,
        `from jobs.settings import BUCKET`,
        `import settings`,
      ].join("\n"),
    });
    expect(ids(detection)).toEqual(["gcp-storage", "sqlite"]);
    expect(unidentified(detection)).toEqual(["pypi:requests", "python:requests"]);
    const storage = detection.dependencies[0];
    expect(storage.evidence).toEqual([
      { path: "jobs/upload.py", source: "reference", ecosystem: "python", package: "google.cloud.storage" },
      { path: "pyproject.toml", line: 4, source: "manifest", ecosystem: "pypi", package: "google-cloud-storage" },
    ]);
  });

  it("reports the vendor only where no product of it is proven in the same file", async () => {
    const detection = await detect({
      "package.json": `{ "dependencies": { "@aws-sdk/client-s3": "^3", "@aws-sdk/credential-providers": "^3" } }`,
      "src/upload.ts": `import { S3Client } from "@aws-sdk/client-s3";`,
      "src/identity.ts": `import { STSClient } from "@aws-sdk/client-sts";`,
    });
    expect(ids(detection)).toEqual(["aws", "aws-s3"]);
    expect(detection.dependencies[0].evidence.map((e) => e.path)).toEqual(["src/identity.ts"]);
  });

  it("returns the same result whatever order the files are listed in", async () => {
    const repo = {
      "package.json": `{ "dependencies": { "pg": "^8", "ioredis": "^5", "zod": "^3" } }`,
      "src/a.ts": `import pg from "pg";\nimport Redis from "ioredis";`,
      "src/b.ts": `import { z } from "zod";\nimport pg from "pg";`,
    };
    const forward = await detect(repo);
    const reversed = await detect(Object.fromEntries(Object.entries(repo).reverse()));
    expect(reversed).toEqual(forward);
    expect(ids(forward)).toEqual(["postgresql", "redis"]);
  });

  it("skips a file it cannot read", async () => {
    const detection = await detectDependencies({
      files: ["package.json", "src/a.ts"],
      read: async () => {
        throw new Error("unreadable");
      },
    });
    expect(detection).toEqual({
      dependencies: [],
      unidentified: [],
      scanned: { manifests: 0, sources: 1 },
    });
  });
});
