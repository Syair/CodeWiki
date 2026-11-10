import { describe, expect, it } from "vitest";
import {
  ECOSYSTEMS,
  identifyPackage,
  KNOWN_DEPENDENCIES,
  normalizePackageName,
  vendorOf,
} from "./known-dependencies";

describe("KNOWN_DEPENDENCIES", () => {
  it("gives every identity a unique id", () => {
    const ids = KNOWN_DEPENDENCIES.map((known) => known.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("maps a pattern to one identity only", () => {
    for (const ecosystem of ECOSYSTEMS) {
      const owners = new Map<string, string>();
      for (const known of KNOWN_DEPENDENCIES) {
        for (const pattern of known.match[ecosystem] ?? []) {
          const key = normalizePackageName(ecosystem, pattern);
          expect(owners.get(key), `${ecosystem} ${pattern}`).toBeUndefined();
          owners.set(key, known.id);
        }
      }
    }
  });

  it("names a listed identity as every vendor", () => {
    const ids = new Set(KNOWN_DEPENDENCIES.map((known) => known.id));
    for (const known of KNOWN_DEPENDENCIES) {
      if (known.vendor) expect(ids.has(known.vendor), known.id).toBe(true);
    }
  });
});

describe("identifyPackage", () => {
  it("prefers an exact name to a prefix", () => {
    expect(identifyPackage("npm", "@aws-sdk/client-s3")?.id).toBe("aws-s3");
    expect(identifyPackage("npm", "@aws-sdk/credential-providers")?.id).toBe("aws");
  });

  it("returns null for a package the table does not list", () => {
    expect(identifyPackage("npm", "lodash")).toBeNull();
    expect(identifyPackage("pypi", "requests")).toBeNull();
  });

  it("compares PyPI and Cargo names in their normalized spelling", () => {
    expect(identifyPackage("pypi", "Sentry_SDK")?.id).toBe("sentry");
    expect(identifyPackage("pypi", "google.cloud.storage")?.id).toBe("gcp-storage");
    expect(identifyPackage("cargo", "tokio_postgres")?.id).toBe("postgresql");
  });

  it("matches a Python module on its longest listed dotted prefix", () => {
    expect(identifyPackage("python", "google.cloud.storage.blob")?.id).toBe("gcp-storage");
    expect(identifyPackage("python", "google.cloud.tasks_v2")?.id).toBe("gcp");
    expect(identifyPackage("python", "google")).toBeNull();
    // A Python module is not a registry name: `stripe_utils` is not `stripe`.
    expect(identifyPackage("python", "stripe_utils")).toBeNull();
  });

  it("does not let an npm prefix reach an unrelated package", () => {
    expect(identifyPackage("npm", "stripe-mock-server")).toBeNull();
    expect(identifyPackage("npm", "@stripe/stripe-js")?.id).toBe("stripe");
  });
});

describe("vendorOf", () => {
  it("names the generic identity of a product", () => {
    expect(vendorOf("aws-s3")).toBe("aws");
    expect(vendorOf("stripe")).toBeUndefined();
    expect(vendorOf("not-listed")).toBeUndefined();
  });
});
