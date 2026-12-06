import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BufferJSON, initAuthCreds } from "@whiskeysockets/baileys";
import {
  deleteFileAuthState,
  getFileSavedSessionIds,
  listFileSessionsWithMetadata,
  useFileAuthState,
} from "@/baileys/authState/file";

async function withLegacyState(run: (id: string, dir: string) => Promise<void>) {
  const id = `fixture-auth-${randomUUID()}`;
  const dir = join(process.cwd(), "sessions", `md_${id}`);
  await mkdir(dir, { recursive: true });
  try {
    const creds = { ...initAuthCreds(), registered: true };
    await writeFile(join(dir, "creds.json"), JSON.stringify(creds, BufferJSON.replacer));
    await writeFile(join(dir, "metadata.json"), JSON.stringify({ sessionName: "Fixture" }));
    await run(id, dir);
  } finally {
    deleteFileAuthState(id);
  }
}

test("file auth reopens legacy credentials and escaped key files without migration", async () => {
  await withLegacyState(async (id, dir) => {
    const original = Buffer.from([1, 2, 3]);
    await writeFile(
      join(dir, "app-state-sync-key-A__B=.json"),
      JSON.stringify({ keyData: original }, BufferJSON.replacer),
    );
    const { state, saveCreds } = await useFileAuthState(id);
    expect(state.creds.registered).toBe(true);
    expect(state.creds.noiseKey.public).toHaveLength(32);
    expect((await state.keys.get("app-state-sync-key", ["A/B="]))["A/B="]?.keyData).toEqual(
      original,
    );
    await state.keys.set({ "lid-mapping": { "987654321": "628111111111" } });
    state.creds.nextPreKeyId += 1;
    await saveCreds();
    const reopened = await useFileAuthState(id);
    expect(reopened.state.creds.nextPreKeyId).toBe(state.creds.nextPreKeyId);
    expect(await reopened.state.keys.get("lid-mapping", ["987654321"])).toEqual({
      "987654321": "628111111111",
    });
    await expect(readFile(join(dir, "lid-mapping-987654321.json"), "utf8")).resolves.toBe(
      '"628111111111"',
    );
  });
});

test("file auth discovers backup-only credentials and preserves recoverable data", async () => {
  await withLegacyState(async (id, dir) => {
    const primary = join(dir, "creds.json");
    await rename(primary, `${primary}.bak`);
    expect(getFileSavedSessionIds()).toContain(id);
    expect(listFileSessionsWithMetadata().find((session) => session.id === id)?.paired).toBe(true);
    const auth = await useFileAuthState(id);
    expect(auth.state.creds.registered).toBe(true);
    await writeFile(primary, "{}");
    expect((await useFileAuthState(id)).state.creds.registered).toBe(true);
    await auth.saveCreds();
    await writeFile(primary, "{truncated-again");
    expect((await useFileAuthState(id)).state.creds.registered).toBe(true);
    await writeFile(`${primary}.bak`, "{also-truncated");
    await expect(useFileAuthState(id)).rejects.toThrow("Corrupt auth record");
  });
});

test("file auth removes key backups on delete and preserves Baileys enumeration", async () => {
  await withLegacyState(async (id) => {
    const { state } = await useFileAuthState(id);
    await state.keys.set({ session: { "123.0": Buffer.from([1]) } });
    await Promise.all([
      state.keys.set({
        "lid-mapping": { "987654321": "628111111111" },
        session: { "123.0": Buffer.from([2]) },
      }),
      state.keys.set({ session: { "123.0": Buffer.from([3]) } }),
    ]);
    expect((await state.keys.get("session", ["123.0"]))["123.0"]).toEqual(Buffer.from([3]));
    const ids = state.keys.listIds?.("session");
    const records = state.keys.list?.("session");
    if (!ids || !records) throw new Error("Expected file key enumeration");
    expect(await Array.fromAsync(ids)).toEqual(["123.0"]);
    expect(await Array.fromAsync(records)).toEqual([["123.0", Buffer.from([3])]]);
    await state.keys.set({ session: { "123.0": null } });
    expect(await state.keys.get("session", ["123.0"])).toEqual({});
  });
});
