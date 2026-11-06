/**
 * The machine-local secret store (`~/.codewiki/secrets.json`): one API key per
 * {@link CredentialProvider}, behind a cross-process lock, written owner-only.
 * An environment variable named by the provider's declaration overrides the
 * stored key. Never exposed through HTTP beyond configured/source status.
 */

import { mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { withCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { OperationError } from "@/lib/outcome";
import { userStateDir, userStateLockDir } from "@/lib/util/user-state";
import {
  CREDENTIAL_PROVIDERS,
  credentialProvider,
  isCredentialProvider,
  type CredentialProvider,
} from "./providers";

const secretsPath = () => join(userStateDir(), "secrets.json");
/** Where keys were stored before they moved under the CodeWiki home. */
const legacySecretsPath = () => join(homedir(), "secrets.json");
const secretsLockDir = () => userStateLockDir("secrets");
const MAX_API_KEY_LENGTH = 4096;

type SecretFile = {
  version: 1;
  providers: Partial<Record<CredentialProvider, { apiKey: string }>>;
};

type CredentialSource = "environment" | "stored";

export type CredentialStatus = {
  configured: boolean;
  source: CredentialSource | null;
};

type ProviderCredential = {
  apiKey: string;
  source: CredentialSource;
};

function emptySecretFile(): SecretFile {
  return { version: 1, providers: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSecretFile(text: string): SecretFile | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.providers)) {
      return null;
    }
    if (Object.keys(parsed).some((key) => key !== "version" && key !== "providers")) {
      return null;
    }
    if (Object.keys(parsed.providers).some((key) => !isCredentialProvider(key))) return null;
    const secrets = emptySecretFile();
    for (const { id } of CREDENTIAL_PROVIDERS) {
      const provider = parsed.providers[id];
      if (provider === undefined) continue;
      if (!isRecord(provider) || Object.keys(provider).some((key) => key !== "apiKey")) return null;
      if (typeof provider.apiKey !== "string") return null;
      const apiKey = provider.apiKey.trim();
      if (!apiKey || apiKey.length > MAX_API_KEY_LENGTH) return null;
      secrets.providers[id] = { apiKey };
    }
    return secrets;
  } catch {
    return null;
  }
}

type ReadSecretFile = { exists: boolean; value: SecretFile | null };

async function readSecretFile(path: string): Promise<ReadSecretFile> {
  try {
    return { exists: true, value: parseSecretFile(await readFile(path, "utf8")) };
  } catch (error) {
    return {
      exists: (error as NodeJS.ErrnoException).code !== "ENOENT",
      value: null,
    };
  }
}

/** Create and publish the secret file without ever staging world-readable bytes. */
async function writeRestricted(contents: string): Promise<void> {
  await mkdir(userStateDir(), { recursive: true, mode: 0o700 });
  await atomicReplace(secretsPath(), contents, { mode: 0o600 });
}

function serializeSecretFile(secrets: SecretFile): string {
  return JSON.stringify(secrets, null, 2);
}

async function migrateLegacy(secrets: SecretFile): Promise<void> {
  try {
    await writeRestricted(serializeSecretFile(secrets));
  } catch {
    // A readable legacy key remains usable even when its replacement path is
    // temporarily unwritable; the next read/write can retry migration.
  }
}

/** Read stored credentials asynchronously; migration is opt-in for locked writes. */
async function readStored(opts: { migrateLegacy?: boolean } = {}): Promise<SecretFile> {
  const current = await readSecretFile(secretsPath());
  if (current.exists) return current.value ?? emptySecretFile();

  const legacy = await readSecretFile(legacySecretsPath());
  if (!legacy.value) return emptySecretFile();
  if (opts.migrateLegacy) await migrateLegacy(legacy.value);
  return legacy.value;
}

function normalizeApiKey(value: string, provider: CredentialProvider): string {
  const apiKey = value.trim();
  const { name } = credentialProvider(provider);
  // The caller's to fix, so a refusal every surface reports as theirs.
  if (!apiKey) throw new OperationError("bad-request", `${name} API key is required`);
  if (apiKey.length > MAX_API_KEY_LENGTH) {
    throw new OperationError(
      "bad-request",
      `${name} API key must be at most ${MAX_API_KEY_LENGTH} characters`,
    );
  }
  return apiKey;
}

/** Environment configuration is authoritative over the machine-local store. */
export async function getProviderCredential(provider: CredentialProvider): Promise<ProviderCredential | null> {
  const fromEnvironment = process.env[credentialProvider(provider).credentialEnv]?.trim();
  if (fromEnvironment) return { apiKey: fromEnvironment, source: "environment" };
  const stored = (await readStored()).providers[provider]?.apiKey.trim();
  return stored ? { apiKey: stored, source: "stored" } : null;
}

export async function getProviderCredentialStatus(provider: CredentialProvider): Promise<CredentialStatus> {
  const credential = await getProviderCredential(provider);
  return credential
    ? { configured: true, source: credential.source }
    : { configured: false, source: null };
}

export async function saveProviderCredential(provider: CredentialProvider, value: string): Promise<void> {
  const apiKey = normalizeApiKey(value, provider);
  await withCrossProcessLock(secretsLockDir(), async () => {
    const secrets = await readStored({ migrateLegacy: true });
    secrets.providers[provider] = { apiKey };
    await writeRestricted(serializeSecretFile(secrets));
  });
}

export async function removeStoredProviderCredential(provider: CredentialProvider): Promise<void> {
  await withCrossProcessLock(secretsLockDir(), async () => {
    const secrets = await readStored({ migrateLegacy: true });
    delete secrets.providers[provider];
    if (Object.keys(secrets.providers).length === 0) {
      // Keep an empty owned file when a valid legacy file remains. Otherwise a
      // later read would migrate that legacy key back after the user removed it.
      const legacy = await readSecretFile(legacySecretsPath());
      if (legacy.value) {
        await writeRestricted(serializeSecretFile(secrets));
        return;
      }
      await rm(secretsPath(), { force: true });
      return;
    }
    await writeRestricted(serializeSecretFile(secrets));
  });
}

/**
 * Every key a transcript or log could echo, from every provider, whether it
 * came from the environment or the store, each once. The store is read once;
 * an unreadable one contributes nothing, since nothing could have used it.
 */
export async function allKnownSecrets(): Promise<string[]> {
  let stored: SecretFile;
  try {
    stored = await readStored();
  } catch {
    stored = emptySecretFile();
  }
  const secrets = new Set<string>();
  for (const { id, credentialEnv } of CREDENTIAL_PROVIDERS) {
    const fromEnvironment = process.env[credentialEnv]?.trim();
    if (fromEnvironment) secrets.add(fromEnvironment);
    const apiKey = stored.providers[id]?.apiKey.trim();
    if (apiKey) secrets.add(apiKey);
  }
  return [...secrets];
}
