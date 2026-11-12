/**
 * Naming for the second external-dependency study
 * (bench/experiments/dependency-naming/preregistration.md).
 *
 * The detector finds candidate names with no Agent call: packages the table
 * does not list, and hosts from URL literals. Here an Agent says what each
 * name is. It gets the names and nothing else — no file content, no repository
 * tools, an empty working directory — so an answer depends on the name alone
 * and could be kept per name.
 *
 * This lives in the bench layer on purpose: where naming belongs in the
 * product, and where its answers are kept, is a decision this study comes
 * before.
 */

import { z } from "zod";
import type { Agent } from "@/lib/agents/agent";
import { generateValidatedJson } from "@/lib/agents/agent-json";
import { mapBounded } from "@/lib/util/async";
import type { DependencyDetection } from "@/lib/code/dependencies/detect";
import {
  DEPENDENCY_KINDS,
  KNOWN_DEPENDENCIES,
  normalizePackageName,
  type DependencyIdentity,
  type Ecosystem,
} from "@/lib/code/dependencies/known-dependencies";

/** Bump when a prompt below changes: a kept answer is only as good as the question it answered. */
export const NAMING_PROMPT_VERSION = 1;

export type NameCandidate =
  | { type: "package"; ecosystem: Ecosystem; name: string }
  | { type: "host"; name: string };

export type Naming = { candidate: NameCandidate; identity: DependencyIdentity | null };

const ID = /^[a-z0-9][a-z0-9-]*$/;

/** Identities that stand for a vendor in general, not for one of its products. */
const VENDORS: ReadonlySet<string> = new Set(
  KNOWN_DEPENDENCIES.flatMap((known) => (known.vendor ? [known.vendor] : [])),
);

const answerSchema = z.object({
  answers: z.array(
    z.object({
      n: z.number().int().positive(),
      id: z.string().nullable(),
      name: z.string().nullish(),
      kind: z.enum(DEPENDENCY_KINDS).nullish(),
      vendor: z.string().nullish(),
    }),
  ),
});

const ID_RULES = `Ids are lower-case kebab-case and name the product, not just its vendor.
A cloud vendor's product takes the vendor as a prefix: aws-s3, aws-ses, gcp-storage, azure-blob-storage, cloudflare-r2.
Anything else takes its plain common name: postgresql, redis, stripe, github, openai, sentry.
Use a vendor alone (aws, gcp, azure, cloudflare) only when the name covers the vendor's products in general and no one product can be named.
When the product is in this list, use the listed id exactly:
${KNOWN_DEPENDENCIES.map((known) => known.id).join(", ")}`;

const ANSWER_FORMAT = `Answer with one JSON object and nothing else:
{"answers":[{"n":1,"id":null},{"n":2,"id":"stripe","name":"Stripe","kind":"service"},{"n":3,"id":"aws-s3","name":"Amazon S3","kind":"cloud","vendor":"aws"}]}
- One answer for every numbered name, in order.
- "id": null means it is not an external dependency.
- "kind" is one of: service (a third-party hosted service, or a separate server product run beside an app), cloud (a product of a cloud vendor), database (a database, cache or search engine), queue (a message broker, queue or job service).
- "vendor" only for a cloud vendor's product.`;

const PACKAGE_PROMPT = `You are given package names taken from one software project's manifests and imports. You see only the names.

An external dependency is something a program talks to but does not contain: a third-party service, a cloud product, a database or a queue.

For each package, decide whether it is a client, SDK, driver or adapter made for ONE specific external dependency.
- Yes: "stripe" is the client for Stripe. "pg" and "psycopg" are drivers for PostgreSQL. "@aws-sdk/client-s3" is the client for Amazon S3. "posthog-node" is the client for PostHog. "tika-client" is the client for Apache Tika.
- No: a framework, an ORM or toolkit that works with many databases or providers, a generic HTTP, OAuth, mail or storage library, a multi-provider abstraction, a UI or utility library, a build, lint, type or test tool. These are libraries, even when they can reach a service.
- Name the one product, in full: the client for Apache Tika is apache-tika, not tika. The Google Cloud KMS client is gcp-kms, not gcp.
- A package that covers one vendor's products in general (such as "boto3") names the vendor alone.
- When you do not recognize a package, or cannot tell which one product it is for, answer null. A wrong name is worse than a missing one.

${ID_RULES}

${ANSWER_FORMAT}`;

const HOST_PROMPT = `You are given host names taken from URL string literals in one software project's source code. You see only the hosts.

An external dependency is something a program talks to but does not contain: a third-party service, a cloud product, a database or a queue.

For each host, decide whether it is an endpoint that programs call: an API, a sign-in or token endpoint, a webhook receiver, a telemetry or ingest endpoint, a storage or model endpoint. If it is, name the product behind it.
- Yes: "api.github.com" is GitHub. "hooks.slack.com" is Slack. "api.openai.com" is OpenAI. "login.microsoftonline.com" is Microsoft Entra ID. "accounts.google.com" is Google sign-in.
- No: a website, a documentation, marketing, blog, status or support site, a page on a code host, a social profile, an app store, a CDN, a font or static-asset host, an image placeholder, a link shortener, a namespace or schema address. Code links to these; it does not depend on them.
- A bare product domain ("github.com", "stripe.com") is a website unless that exact host is where the product's API or sign-in lives.
- Name the one product, in full, with its maker first when the product's own name is short or generic: google-sign-in, microsoft-entra-id, cloudflare-turnstile, avalara-avatax.
- Never answer a host with a vendor alone. When a host serves many products of one vendor ("www.googleapis.com") and no one product can be named, answer null.
- When you do not recognize a host, or cannot tell whether programs call it, answer null. A wrong name is worse than a missing one.

${ID_RULES}

${ANSWER_FORMAT}`;

function listing(candidates: readonly NameCandidate[]): string {
  return candidates
    .map((candidate, index) =>
      candidate.type === "package"
        ? `${index + 1}. ${candidate.name}  (${candidate.ecosystem === "python" ? "Python module" : candidate.ecosystem})`
        : `${index + 1}. ${candidate.name}`,
    )
    .join("\n");
}

async function nameBatch(
  agent: Agent,
  candidates: readonly NameCandidate[],
  cwd: string,
): Promise<{ ok: true; namings: Naming[] } | { ok: false; error: string }> {
  const type = candidates[0].type;
  const outcome = await generateValidatedJson<z.infer<typeof answerSchema>, Naming[]>({
    agent,
    label: "Dependency naming",
    requiredKey: "answers",
    schema: answerSchema,
    cwd,
    repositoryAccess: { mode: "none" },
    maxAttempts: 3,
    buildPrompt: (errors) =>
      [
        type === "package" ? PACKAGE_PROMPT : HOST_PROMPT,
        `The ${type === "package" ? "packages" : "hosts"}:\n${listing(candidates)}`,
        ...(errors.length ? [`Your last answer was rejected:\n${errors.map((e) => `- ${e}`).join("\n")}`] : []),
      ].join("\n\n"),
    transform: (data) => {
      const errors: string[] = [];
      const byNumber = new Map(data.answers.map((answer) => [answer.n, answer]));
      const namings: Naming[] = [];
      for (const [index, candidate] of candidates.entries()) {
        const answer = byNumber.get(index + 1);
        if (!answer) {
          errors.push(`no answer for ${index + 1}`);
          continue;
        }
        if (answer.id === null) {
          namings.push({ candidate, identity: null });
          continue;
        }
        const id = answer.id.trim().toLowerCase();
        if (!ID.test(id)) errors.push(`${index + 1}: id "${answer.id}" is not lower-case kebab-case`);
        if (!answer.kind) errors.push(`${index + 1}: a named dependency needs a kind`);
        if (!ID.test(id) || !answer.kind) continue;
        const known = KNOWN_DEPENDENCIES.find((entry) => entry.id === id);
        const vendor = answer.vendor?.trim().toLowerCase();
        namings.push({
          candidate,
          // A listed id keeps the table's own name, kind and vendor: one product, one identity.
          identity: known
            ? { id, name: known.name, kind: known.kind, ...(known.vendor ? { vendor: known.vendor } : {}) }
            : {
                id,
                name: answer.name?.trim() || id,
                kind: answer.kind,
                ...(vendor && ID.test(vendor) && vendor !== id ? { vendor } : {}),
              },
        });
      }
      return errors.length ? { errors } : { value: namings };
    },
  });
  return outcome.ok ? { ok: true, namings: outcome.value } : { ok: false, error: outcome.error };
}

/** The names of a detection the Agent is asked about, in a stable order. */
export function nameCandidatesOf(
  detection: DependencyDetection,
  include: { hosts: boolean },
): NameCandidate[] {
  const packages = detection.unidentified
    // A package declared for development only, and imported nowhere, is tooling.
    .filter((entry) => entry.evidence.some((e) => !e.dev))
    .map((entry): NameCandidate => ({ type: "package", ecosystem: entry.ecosystem, name: entry.name }));
  // Where the table can say only the vendor (`@google-cloud/kms` is "Google
  // Cloud"), the Agent is asked for the product. The vendor stays listed.
  const seen = new Set(packages.map((candidate) => `${candidate.type === "package" ? candidate.ecosystem : ""}\0${candidate.name}`));
  for (const { identity, evidence } of detection.dependencies) {
    if (!VENDORS.has(identity.id)) continue;
    for (const e of evidence) {
      if (e.dev) continue;
      const name = normalizePackageName(e.ecosystem, e.package);
      const key = `${e.ecosystem}\0${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      packages.push({ type: "package", ecosystem: e.ecosystem, name });
    }
  }
  const hosts = include.hosts
    ? (detection.hosts ?? []).map((entry): NameCandidate => ({ type: "host", name: entry.host }))
    : [];
  return [...packages, ...hosts];
}

export type NamingRun = {
  namings: Naming[];
  /** Batches the Agent could not answer validly; their names stay unnamed. */
  failures: string[];
};

export async function nameCandidates(
  agent: Agent,
  candidates: readonly NameCandidate[],
  options: { cwd: string; batchSize?: number; concurrency?: number },
): Promise<NamingRun> {
  const batchSize = options.batchSize ?? 40;
  const batches: NameCandidate[][] = [];
  // Packages and hosts are asked apart: the two questions differ.
  for (const type of ["package", "host"] as const) {
    const ofType = candidates.filter((candidate) => candidate.type === type);
    for (let at = 0; at < ofType.length; at += batchSize) batches.push(ofType.slice(at, at + batchSize));
  }
  const results = await mapBounded(batches, options.concurrency ?? 4, (batch) =>
    nameBatch(agent, batch, options.cwd),
  );
  const run: NamingRun = { namings: [], failures: [] };
  for (const [index, result] of results.entries()) {
    if (result.ok) run.namings.push(...result.namings);
    else {
      run.failures.push(`${batches[index][0].type} batch ${index + 1}: ${result.error}`);
      run.namings.push(...batches[index].map((candidate) => ({ candidate, identity: null })));
    }
  }
  return run;
}

export type ListedDependency = {
  identity: DependencyIdentity;
  /** What named it: the table, or the Agent from a package or a host. */
  via: ("table" | "package" | "host")[];
  /** The names that led to it. */
  names: string[];
};

/**
 * One list from the table's answers and the Agent's. A dependency the table
 * found only in development declarations is dropped, by the same rule that
 * keeps such packages from the Agent.
 */
export function listDependencies(
  detection: DependencyDetection,
  namings: readonly Naming[],
): ListedDependency[] {
  const listed = new Map<string, ListedDependency>();
  const add = (identity: DependencyIdentity, via: ListedDependency["via"][number], name: string) => {
    const entry = listed.get(identity.id) ?? { identity, via: [], names: [] };
    if (!entry.via.includes(via)) entry.via.push(via);
    if (!entry.names.includes(name)) entry.names.push(name);
    listed.set(identity.id, entry);
  };
  for (const { identity, evidence } of detection.dependencies) {
    if (evidence.every((e) => e.source === "manifest" && e.dev)) continue;
    for (const e of evidence) add(identity, "table", e.package);
  }
  for (const { candidate, identity } of namings) {
    if (identity) add(identity, candidate.type, candidate.name);
  }
  return [...listed.values()].sort((a, b) => (a.identity.id < b.identity.id ? -1 : 1));
}
