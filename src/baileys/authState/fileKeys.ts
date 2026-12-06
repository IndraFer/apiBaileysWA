import { randomUUID } from "node:crypto";
import { mkdir, opendir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type AuthenticationCreds,
  type AuthenticationState,
  BufferJSON,
  initAuthCreds,
  proto,
  type SignalDataType,
  type SignalDataTypeMap,
} from "@whiskeysockets/baileys";

class CorruptAuthRecord extends Error {
  constructor(path: string) {
    super(`Corrupt auth record: ${path}`);
  }
}

// Multiple sockets in this process can briefly refer to the same session.
// Serialize by path; the session directory must not be shared across processes.
const pendingWrites = new Map<string, Promise<void>>();

async function mutate(path: string, work: () => Promise<void>): Promise<void> {
  const next = (pendingWrites.get(path) ?? Promise.resolve()).catch(() => {}).then(work);
  pendingWrites.set(path, next);
  try {
    await next;
  } finally {
    if (pendingWrites.get(path) === next) pendingWrites.delete(path);
  }
}

type ValidateRecord = (value: unknown) => boolean;

function isCredentials(value: unknown): value is AuthenticationCreds {
  const creds = value as AuthenticationCreds | null;
  return (
    typeof creds?.registered === "boolean" &&
    creds.noiseKey?.public?.length === 32 &&
    creds.noiseKey?.private?.length === 32
  );
}

async function readRecord(
  path: string,
  validate?: ValidateRecord,
): Promise<{ raw: string; value: unknown } | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const value: unknown = JSON.parse(raw, BufferJSON.reviver);
    if (value !== null && (!validate || validate(value))) return { raw, value };
  } catch {
    // Do not include parse errors: they can contain snippets of secret keys.
  }
  throw new CorruptAuthRecord(path);
}

async function load(path: string, validate?: ValidateRecord): Promise<unknown> {
  await pendingWrites.get(path);
  let damaged: CorruptAuthRecord | undefined;
  try {
    const primary = await readRecord(path, validate);
    if (primary) return primary.value;
  } catch (error) {
    if (!(error instanceof CorruptAuthRecord)) throw error;
    damaged = error;
  }
  const backup = await readRecord(`${path}.bak`, validate);
  if (backup) return backup.value;
  if (damaged) throw damaged;
  return undefined;
}

async function replace(path: string, raw: string): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, raw, { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

function persist(path: string, value: unknown, validate?: ValidateRecord): Promise<void> {
  const raw = JSON.stringify(value, BufferJSON.replacer);
  return mutate(path, async () => {
    // Never replace a good backup with an unreadable primary. Leave the primary
    // in place until the next atomically replaces it, including after recovery.
    const previous = await readRecord(path, validate).catch((error: unknown) => {
      if (!(error instanceof CorruptAuthRecord)) throw error;
      return undefined;
    });
    if (previous) await replace(`${path}.bak`, previous.raw);
    await replace(path, raw);
  });
}

function removeRecord(path: string): Promise<void> {
  return mutate(path, async () => {
    // Remove the backup first so a crash cannot resurrect a deleted key.
    await rm(`${path}.bak`, { force: true });
    await rm(path, { force: true });
  });
}

function keyFilename(type: SignalDataType, id: string): string {
  if (!/^[a-z-]+$/.test(type) || id.includes("\0")) throw new Error("Invalid Signal key name");
  // Preserve the on-disk naming used by Baileys, including Base64 key IDs.
  return `${type}-${id.replace(/[/\\]/g, "__").replace(/:/g, "-")}.json`;
}

async function* listKeyIds(dir: string, type: SignalDataType): AsyncGenerator<string> {
  const prefix = `${type}-`;
  const seen = new Set<string>();
  for await (const entry of await opendir(dir)) {
    const name = entry.name.replace(/\.bak$/, "");
    if (!entry.isFile() || !name.startsWith(prefix) || !name.endsWith(".json")) continue;
    if (type === "sender-key" && name.startsWith("sender-key-memory-")) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    const id = name.slice(prefix.length, -5);
    yield type === "sender-key"
      ? id.replace(/--/g, "::")
      : type === "app-state-sync-key"
        ? id.replace(/__/g, "/")
        : id;
  }
}

export async function openFileKeys(dir: string): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
}> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const credentialsPath = join(dir, "creds.json");
  const saved = (await load(credentialsPath, isCredentials)) as AuthenticationCreds | undefined;
  const creds = saved ?? initAuthCreds();

  async function getKey<T extends SignalDataType>(type: T, id: string) {
    const value = await load(join(dir, keyFilename(type, id)));
    const restored =
      type === "app-state-sync-key" && value !== undefined
        ? proto.Message.AppStateSyncKeyData.fromObject(value as Record<string, unknown>)
        : value;
    return restored as SignalDataTypeMap[T] | undefined;
  }

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const entries = await Promise.all(ids.map(async (id) => [id, await getKey(type, id)]));
          return Object.fromEntries(entries.filter(([, value]) => value !== undefined));
        },
        set: async (data) => {
          // Queue the whole batch before awaiting I/O so an older batch
          // cannot overwrite a later write to the same record.
          const writes = (Object.keys(data) as SignalDataType[]).flatMap((type) =>
            Object.entries(data[type] ?? {}).map(async ([id, value]) => {
              const path = join(dir, keyFilename(type, id));
              return value === null ? removeRecord(path) : persist(path, value);
            }),
          );
          await Promise.all(writes);
        },
        listIds: (type) => listKeyIds(dir, type),
        list: async function* (type) {
          for await (const id of listKeyIds(dir, type)) {
            const value = await getKey(type, id);
            if (value !== undefined) yield [id, value] as const;
          }
        },
      },
    },
    saveCreds: () => persist(credentialsPath, creds, isCredentials),
  };
}
