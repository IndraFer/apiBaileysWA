import { randomUUID } from "node:crypto";
import {
  createWriteStream,
  lstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  rmdirSync,
} from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";
import { fromBufferPromise } from "yauzl";

interface StagedFile {
  name: string;
  source: string;
  stage: string;
}

interface RestorePolicy {
  maxEntries: number;
  maxBytes: number;
  validPath: (name: string) => boolean;
  transformJson: (name: string, text: string) => string | undefined;
  select: (files: StagedFile[]) => StagedFile[];
}

const MAX_JSON_BYTES = 1024 * 1024;
const running = new Set<string>();

// Node 20 does not expose zlib.crc32. Keep the same incremental checksum there.
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  for (let bit = 0; bit < 8; bit++) index = (index >>> 1) ^ (index & 1 ? 0xedb88320 : 0);
  return index;
});
const crc32 =
  zlib.crc32 ??
  ((bytes: Buffer, prior: number): number => {
    let crc = ~prior;
    for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
    return ~crc >>> 0;
  });

function stat(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function ensureDirectory(path: string, created: Set<string>): void {
  const current = stat(path);
  if (current?.isDirectory()) return;
  if (current) throw new Error("Restore destination is not a regular directory");
  mkdirSync(path, { mode: 0o700 });
  created.add(path);
}

function publish(
  root: string,
  files: StagedFile[],
  created: Set<string>,
  retain: Set<string>,
): void {
  const prepared = files.map(({ name, source, stage }) => {
    const target = join(root, name);
    let parent = root;
    for (const part of name.split("/").slice(0, -1)) {
      parent = join(parent, part);
      ensureDirectory(parent, created);
    }
    const existing = stat(target);
    if (existing && !existing.isFile())
      throw new Error("Restore destination is not a regular file");
    const previous = existing ? join(stage, `${randomUUID()}.previous`) : undefined;
    if (previous) linkSync(target, previous);
    return { target, source, stage, previous };
  });

  let applied = 0;
  try {
    for (const { source, target } of prepared) {
      renameSync(source, target);
      applied++;
    }
  } catch (error) {
    let rollbackFailed = false;
    for (const { previous, target, stage } of prepared.slice(0, applied).reverse()) {
      try {
        if (previous) renameSync(previous, target);
        else rmSync(target);
      } catch {
        retain.add(stage);
        rollbackFailed = true;
      }
    }
    if (rollbackFailed)
      throw new Error(
        "Restore rollback incomplete; original files retained in restore staging directories",
      );
    throw error;
  }
}

/** Stage on the destination filesystem, then publish only after the archive validates. */
export async function restoreZip(
  root: string,
  bytes: Uint8Array,
  policy: RestorePolicy,
): Promise<void> {
  if (running.has(root)) throw new Error("A backup restore is already running");
  running.add(root);
  const created = new Set<string>();
  const stages = new Map<string, string>();
  const retain = new Set<string>();
  try {
    const zip = await fromBufferPromise(
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      {
        strictFileNames: true,
        validateEntrySizes: true,
      },
    ).catch((error) => {
      throw new Error(`Invalid backup archive: ${error.message}`);
    });
    try {
      if (zip.entryCount > policy.maxEntries) throw new Error("Archive contains too many entries");
      const files: StagedFile[] = [];
      const names = new Set<string>();
      let declared = 0;
      let expanded = 0;
      for await (const entry of zip.eachEntry()) {
        const name = entry.fileName;
        const key = name.toLowerCase();
        if (!policy.validPath(name) || names.has(key))
          throw new Error(`Refusing unsafe path in archive: ${name}`);
        names.add(key);
        declared += entry.uncompressedSize;
        if (declared > policy.maxBytes) throw new Error("Archive expands beyond the size limit");
        const json = name === "manifest.json" || /^sessions\/md_[^/]+\/metadata\.json$/.test(name);
        if (json && entry.uncompressedSize > MAX_JSON_BYTES)
          throw new Error("Backup metadata exceeds the size limit");
        const base = name === "manifest.json" ? "data" : name.split("/")[0];
        let stage = stages.get(base);
        if (!stage) {
          const parent = join(root, base);
          ensureDirectory(parent, created);
          stage = mkdtempSync(join(parent, ".restore-"));
          stages.set(base, stage);
        }
        const source = join(stage, String(names.size));
        let checksum = 0;
        let fileBytes = 0;
        const verify = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            fileBytes += chunk.length;
            expanded += chunk.length;
            if (expanded > policy.maxBytes || fileBytes > entry.uncompressedSize) {
              callback(new Error("Archive expands beyond the size limit"));
              return;
            }
            checksum = crc32(chunk, checksum);
            callback(null, chunk);
          },
        });
        await pipeline(
          await zip.openReadStreamPromise(entry),
          verify,
          createWriteStream(source, { flags: "wx", mode: 0o600 }),
        );
        if (checksum !== entry.crc32 || fileBytes !== entry.uncompressedSize)
          throw new Error("Backup file failed integrity validation");
        if (json) {
          const transformed = policy.transformJson(name, await readFile(source, "utf8"));
          if (transformed !== undefined) await writeFile(source, transformed, "utf8");
        }
        if (name !== "manifest.json") files.push({ name, source, stage });
      }
      publish(root, policy.select(files), created, retain);
    } catch (error) {
      if (
        error instanceof Error &&
        /invalid relative path|absolute path|invalid characters/.test(error.message)
      ) {
        throw new Error("Refusing unsafe path in archive");
      }
      throw error;
    } finally {
      zip.close();
    }
  } finally {
    try {
      for (const stage of stages.values())
        if (!retain.has(stage)) rmSync(stage, { recursive: true, force: true });
      for (const path of [...created].reverse()) {
        try {
          rmdirSync(path);
        } catch {
          /* Directory now holds restored or recovery files. */
        }
      }
    } finally {
      running.delete(root);
    }
  }
}
