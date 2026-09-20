import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { withCrossProcessLock } from "@/lib/fs/cross-process-lock";

const HOME_DIR = homedir();
const SECRETS_DIR = join(HOME_DIR, ".codewiki");
const SECRETS_PATH = join(SECRETS_DIR, "secrets.json");
const LEGACY_SECRETS_PATH = join(HOME_DIR, "secrets.json");
const SECRETS_LOCK_DIR = join(HOME_DIR, ".codewiki", ".locks", "secrets");
const MAX_API_KEY_LENGTH = 4096;

const PROVIDERS = {
  deepseek: { name: "DeepSeek", env: "DEEPSEEK_API_KEY" },
  typesafe: { name: "TypeSafe", env: "TYPESAFE_API_KEY" },
} as const;
export type CredentialProvider = keyof typeof PROVIDERS;

type SecretFile = {
  version: 1;
  providers: Partial<Record<CredentialProvider, { apiKey: string }>>;
};

export type CredentialSource = "environment" | "stored";
export type DeepSeekCredentialSource = CredentialSource;

export type CredentialStatus = {
  configured: boolean;
  source: CredentialSource | null;
};

export type ProviderCredential = {
  apiKey: string;
  source: CredentialSource;
};

export type DeepSeekCredentialStatus = CredentialStatus;
export type DeepSeekCredential = ProviderCredential;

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
    if (Object.keys(parsed.providers).some((key) => !Object.hasOwn(PROVIDERS, key))) return null;
    const secrets = emptySecretFile();
    for (const id of Object.keys(PROVIDERS) as CredentialProvider[]) {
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
  await mkdir(SECRETS_DIR, { recursive: true, mode: 0o700 });
  const staged = `${SECRETS_PATH}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(staged, "wx", 0o600);
    await handle.writeFile(contents, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(staged, SECRETS_PATH);
    await chmod(SECRETS_PATH, 0o600).catch(() => {});
  } finally {
    await handle?.close().catch(() => {});
    await rm(staged, { force: true }).catch(() => {});
  }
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
  const current = await readSecretFile(SECRETS_PATH);
  if (current.exists) return current.value ?? emptySecretFile();

  const legacy = await readSecretFile(LEGACY_SECRETS_PATH);
  if (!legacy.value) return emptySecretFile();
  if (opts.migrateLegacy) await migrateLegacy(legacy.value);
  return legacy.value;
}

function normalizeApiKey(value: string, provider: CredentialProvider): string {
  const apiKey = value.trim();
  if (!apiKey) throw new Error(`${PROVIDERS[provider].name} API key is required`);
  if (apiKey.length > MAX_API_KEY_LENGTH) {
    throw new Error(`${PROVIDERS[provider].name} API key must be at most ${MAX_API_KEY_LENGTH} characters`);
  }
  return apiKey;
}

/** Environment configuration is authoritative over the machine-local store. */
export async function getProviderCredential(provider: CredentialProvider): Promise<ProviderCredential | null> {
  const fromEnvironment = process.env[PROVIDERS[provider].env]?.trim();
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
  await withCrossProcessLock(SECRETS_LOCK_DIR, async () => {
    const secrets = await readStored({ migrateLegacy: true });
    secrets.providers[provider] = { apiKey };
    await writeRestricted(serializeSecretFile(secrets));
  });
}

export async function removeStoredProviderCredential(provider: CredentialProvider): Promise<void> {
  await withCrossProcessLock(SECRETS_LOCK_DIR, async () => {
    const secrets = await readStored({ migrateLegacy: true });
    delete secrets.providers[provider];
    if (Object.keys(secrets.providers).length === 0) {
      // Keep an empty owned file when a valid legacy file remains. Otherwise a
      // later read would migrate that legacy key back after the user removed it.
      const legacy = await readSecretFile(LEGACY_SECRETS_PATH);
      if (legacy.value) {
        await writeRestricted(serializeSecretFile(secrets));
        return;
      }
      await rm(SECRETS_PATH, { force: true });
      return;
    }
    await writeRestricted(serializeSecretFile(secrets));
  });
}

/** Exported for operator diagnostics and tests; never exposed through HTTP. */
export function credentialStorePath(): string {
  return SECRETS_PATH;
}

// Preserve the Agent-facing API while all providers share the same locked store.
export const getDeepSeekCredential = () => getProviderCredential("deepseek");
export const getDeepSeekCredentialStatus = () => getProviderCredentialStatus("deepseek");
export const saveDeepSeekCredential = (value: string) => saveProviderCredential("deepseek", value);
export const removeStoredDeepSeekCredential = () => removeStoredProviderCredential("deepseek");
