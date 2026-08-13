import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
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

type SecretFile = {
  version: 1;
  providers: {
    deepseek?: { apiKey: string };
  };
};

export type DeepSeekCredentialSource = "environment" | "stored";

export type DeepSeekCredentialStatus = {
  configured: boolean;
  source: DeepSeekCredentialSource | null;
};

export type DeepSeekCredential = {
  apiKey: string;
  source: DeepSeekCredentialSource;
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
    if (Object.keys(parsed.providers).some((key) => key !== "deepseek")) return null;

    const provider = parsed.providers.deepseek;
    if (provider === undefined) return emptySecretFile();
    if (!isRecord(provider) || Object.keys(provider).some((key) => key !== "apiKey")) {
      return null;
    }
    if (typeof provider.apiKey !== "string") return null;
    const apiKey = provider.apiKey.trim();
    if (!apiKey || apiKey.length > MAX_API_KEY_LENGTH) return null;

    return {
      version: 1,
      providers: { deepseek: { apiKey } },
    };
  } catch {
    return null;
  }
}

type ReadSecretFile = { exists: boolean; value: SecretFile | null };

function readSecretFileSync(path: string): ReadSecretFile {
  try {
    return { exists: true, value: parseSecretFile(readFileSync(path, "utf8")) };
  } catch (error) {
    return {
      exists: (error as NodeJS.ErrnoException).code !== "ENOENT",
      value: null,
    };
  }
}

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

function readStoredSync(): SecretFile {
  const current = readSecretFileSync(SECRETS_PATH);
  if (current.exists) return current.value ?? emptySecretFile();

  const legacy = readSecretFileSync(LEGACY_SECRETS_PATH);
  // Agent detection is synchronous. A valid legacy file is a read-only
  // fallback here; migration is reserved for the locked async mutations below
  // so this path can never overwrite a newer owned credential.
  return legacy.value ?? emptySecretFile();
}

/** Read and migrate under SECRETS_LOCK_DIR, called only by save/remove. */
async function readStored(): Promise<SecretFile> {
  const current = await readSecretFile(SECRETS_PATH);
  if (current.exists) return current.value ?? emptySecretFile();

  const legacy = await readSecretFile(LEGACY_SECRETS_PATH);
  if (!legacy.value) return emptySecretFile();
  await migrateLegacy(legacy.value);
  return legacy.value;
}

function normalizeApiKey(value: string): string {
  const apiKey = value.trim();
  if (!apiKey) throw new Error("DeepSeek API key is required");
  if (apiKey.length > MAX_API_KEY_LENGTH) {
    throw new Error(`DeepSeek API key must be at most ${MAX_API_KEY_LENGTH} characters`);
  }
  return apiKey;
}

/** Environment configuration is authoritative over the machine-local store. */
export function getDeepSeekCredential(): DeepSeekCredential | null {
  const fromEnvironment = process.env.DEEPSEEK_API_KEY?.trim();
  if (fromEnvironment) return { apiKey: fromEnvironment, source: "environment" };
  const stored = readStoredSync().providers.deepseek?.apiKey.trim();
  return stored ? { apiKey: stored, source: "stored" } : null;
}

export function getDeepSeekCredentialStatus(): DeepSeekCredentialStatus {
  const credential = getDeepSeekCredential();
  return credential
    ? { configured: true, source: credential.source }
    : { configured: false, source: null };
}

export async function saveDeepSeekCredential(value: string): Promise<void> {
  const apiKey = normalizeApiKey(value);
  await withCrossProcessLock(SECRETS_LOCK_DIR, async () => {
    const secrets = await readStored();
    secrets.providers.deepseek = { apiKey };
    await writeRestricted(serializeSecretFile(secrets));
  });
}

export async function removeStoredDeepSeekCredential(): Promise<void> {
  await withCrossProcessLock(SECRETS_LOCK_DIR, async () => {
    const secrets = await readStored();
    delete secrets.providers.deepseek;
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
