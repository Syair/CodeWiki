import { describe, expect, it } from "vitest";
import { manifestKind, parseManifest } from "./manifests";

describe("manifestKind", () => {
  it("recognizes the three manifests at any depth", () => {
    expect(manifestKind("package.json")).toBe("package.json");
    expect(manifestKind("services/api/pyproject.toml")).toBe("pyproject.toml");
    expect(manifestKind("crates/core/Cargo.toml")).toBe("Cargo.toml");
  });

  it("ignores lookalikes", () => {
    expect(manifestKind("package-lock.json")).toBeNull();
    expect(manifestKind("tsconfig.json")).toBeNull();
    expect(manifestKind("docs/cargo.toml.md")).toBeNull();
  });
});

describe("package.json", () => {
  const source = [
    `{`,
    `  "name": "@acme/web",`,
    `  "dependencies": {`,
    `    "stripe": "^14.0.0",`,
    `    "@acme/shared": "workspace:*",`,
    `    "pg-alias": "npm:pg@^8.11.0"`,
    `  },`,
    `  "devDependencies": {`,
    `    "@types/pg": "^8.0.0",`,
    `    "vitest": "^2.0.0"`,
    `  }`,
    `}`,
  ].join("\n");

  it("declares each package on its own line, with dev sections marked", () => {
    expect(parseManifest("package.json", source)).toEqual({
      self: "@acme/web",
      declared: [
        { ecosystem: "npm", name: "stripe", line: 4, dev: false },
        { ecosystem: "npm", name: "pg", line: 6, dev: false },
        { ecosystem: "npm", name: "vitest", line: 10, dev: true },
      ],
    });
  });

  it("finds a package's line in its own section when another section repeats the name", () => {
    const repeated = [
      `{`,
      `  "peerDependencies": {`,
      `    "react": ">=18"`,
      `  },`,
      `  "devDependencies": {`,
      `    "react": "^19.0.0"`,
      `  }`,
      `}`,
    ].join("\n");
    expect(parseManifest("package.json", repeated).declared).toEqual([
      { ecosystem: "npm", name: "react", line: 3, dev: false },
      { ecosystem: "npm", name: "react", line: 6, dev: true },
    ]);
  });

  it("declares nothing for a file that is not JSON", () => {
    expect(parseManifest("package.json", "{ not json")).toEqual({ declared: [] });
  });
});

describe("pyproject.toml", () => {
  it("reads PEP 621 arrays, extras and dependency groups", () => {
    const source = [
      `[project]`,
      `name = "billing"`,
      `dependencies = [`,
      `  "stripe>=7",        # payments`,
      `  "psycopg[binary]>=3.1; python_version > '3.9'",`,
      `]`,
      ``,
      `[project.optional-dependencies]`,
      `dev = ["pytest"]`,
      `s3 = ["boto3"]`,
      ``,
      `[dependency-groups]`,
      `lint = ["ruff"]`,
    ].join("\n");
    expect(parseManifest("pyproject.toml", source)).toEqual({
      self: "billing",
      declared: [
        { ecosystem: "pypi", name: "stripe", line: 4, dev: false },
        { ecosystem: "pypi", name: "psycopg", line: 5, dev: false },
        { ecosystem: "pypi", name: "pytest", line: 9, dev: true },
        { ecosystem: "pypi", name: "boto3", line: 10, dev: false },
        { ecosystem: "pypi", name: "ruff", line: 13, dev: true },
      ],
    });
  });

  it("reads Poetry tables and skips the interpreter", () => {
    const source = [
      `[tool.poetry]`,
      `name = "worker"`,
      ``,
      `[tool.poetry.dependencies]`,
      `python = "^3.11"`,
      `redis = "^5.0"`,
      `sentry-sdk = { version = "^2", extras = ["fastapi"] }`,
      ``,
      `[tool.poetry.group.dev.dependencies]`,
      `pytest = "^8"`,
    ].join("\n");
    expect(parseManifest("pyproject.toml", source)).toEqual({
      self: "worker",
      declared: [
        { ecosystem: "pypi", name: "redis", line: 6, dev: false },
        { ecosystem: "pypi", name: "sentry-sdk", line: 7, dev: false },
        { ecosystem: "pypi", name: "pytest", line: 10, dev: true },
      ],
    });
  });

  it("does not read a build requirement as a dependency", () => {
    const source = [`[build-system]`, `requires = ["hatchling"]`].join("\n");
    expect(parseManifest("pyproject.toml", source).declared).toEqual([]);
  });
});

describe("Cargo.toml", () => {
  it("reads inline, renamed, workspace and sub-table dependencies", () => {
    const source = [
      `[package]`,
      `name = "ingest"`,
      ``,
      `[dependencies]`,
      `tokio-postgres = "0.7"`,
      `s3 = { package = "aws-sdk-s3", version = "1" }`,
      `serde.workspace = true`,
      `shared = { path = "../shared" }`,
      ``,
      `[dependencies.rdkafka]`,
      `version = "0.36"`,
      `features = ["cmake-build"]`,
      ``,
      `[dependencies.local]`,
      `path = "../local"`,
      ``,
      `[target.'cfg(unix)'.dependencies]`,
      `redis = "0.25"`,
      ``,
      `[dev-dependencies]`,
      `criterion = "0.5"`,
    ].join("\n");
    expect(parseManifest("Cargo.toml", source)).toEqual({
      self: "ingest",
      declared: [
        { ecosystem: "cargo", name: "tokio-postgres", line: 5, dev: false },
        { ecosystem: "cargo", name: "aws-sdk-s3", line: 6, dev: false },
        { ecosystem: "cargo", name: "serde", line: 7, dev: false },
        { ecosystem: "cargo", name: "rdkafka", line: 10, dev: false },
        { ecosystem: "cargo", name: "redis", line: 18, dev: false },
        { ecosystem: "cargo", name: "criterion", line: 21, dev: true },
      ],
    });
  });

  it("reads CRLF files with the same line numbers", () => {
    const source = [`[dependencies]`, `redis = "0.25"`].join("\r\n");
    expect(parseManifest("Cargo.toml", source).declared).toEqual([
      { ecosystem: "cargo", name: "redis", line: 2, dev: false },
    ]);
  });
});
