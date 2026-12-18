import { afterAll, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import type { BaileysEventMap, WAMessage } from "@whiskeysockets/baileys";
import { MemoryStore } from "@/baileys/store/memoryStore";

const sessionId = "store-unread";
afterAll(() => {
  rmSync(`sessions/${sessionId}_store.json`, { force: true });
});

const pn = "628123456789@s.whatsapp.net";

test("reactions attach to retained bubbles, not unread counts or activity", async () => {
  const id = "store-reaction-fixture";
  const store = new MemoryStore({ sessionId: id, autoSaveInterval: 0 });
  const events = new EventEmitter();
  store.bind(events as unknown as Parameters<MemoryStore["bind"]>[0]);
  const lid = "100002003@lid";
  store.registerLidMapping(lid, pn);
  const target = { id: "target", remoteJid: pn, fromMe: true };
  const original: WAMessage = {
    key: target,
    messageTimestamp: 100,
    message: { conversation: "Original" },
  };
  const reacted = (id: string, text: string, senderTimestampMs: number): WAMessage => ({
    key: { id, remoteJid: lid, fromMe: false },
    messageTimestamp: 200,
    message: { reactionMessage: { key: { ...target, remoteJid: lid }, text, senderTimestampMs } },
  });
  const upsert = (...messages: WAMessage[]) =>
    events.emit("messages.upsert", { type: "notify", messages });
  try {
    upsert(reacted("add", "👍", 200_000), original);
    expect(store.loadMessages(pn).map(({ key }) => key.id)).toEqual(["target"]);
    expect(store.getChatList()[0]).toMatchObject({ unreadCount: 0, conversationTimestamp: 100 });
    expect(store.getMessage(pn, "target")?.reactions?.map(({ text }) => text)).toEqual(["👍"]);
    const native: BaileysEventMap["messages.reaction"] = [
      {
        key: target,
        reaction: {
          key: { id: "update", remoteJid: pn, fromMe: false },
          text: "🔥",
          senderTimestampMs: 210_000,
        },
      },
    ];
    events.emit("messages.reaction", native);
    expect(store.getMessage(pn, "target")?.reactions?.map(({ text }) => text)).toEqual(["🔥"]);
    upsert(reacted("remove", "", 220_000));
    upsert({ ...original, reactions: [native[0]!.reaction] }, reacted("delayed", "👍", 205_000));
    expect(store.getMessage(pn, "target")?.reactions?.filter(({ text }) => text)).toEqual([]);
    await store.writeToFile(true);
    const reloaded = new MemoryStore({ sessionId: id, autoSaveInterval: 0 });
    await reloaded.readFromFile();
    expect(reloaded.loadMessages(pn).map(({ key }) => key.id)).toEqual(["target"]);
    expect(reloaded.getMessage(pn, "target")?.reactions?.filter(({ text }) => text)).toEqual([]);

    // Older versions wrote the carrier as a standalone message. On load it
    // should attach to its retained target without changing the stored room.
    writeFileSync(
      `sessions/${id}_store.json`,
      JSON.stringify({
        lidMappings: [[lid, pn]],
        messages: {
          [pn]: [
            ["target", original],
            ["legacy", reacted("legacy", "💚", 300_000)],
          ],
        },
      }),
    );
    await reloaded.readFromFile();
    expect(reloaded.loadMessages(pn).map(({ key }) => key.id)).toEqual(["target"]);
    expect(reloaded.getMessage(pn, "target")?.reactions?.map(({ text }) => text)).toEqual(["💚"]);
  } finally {
    store.markDeleted();
    await store.destroy();
  }
});

test("marking a chat read survives a snapshot write", async () => {
  const store = new MemoryStore({ sessionId, autoSaveInterval: 0 });
  const events = new EventEmitter();
  store.bind(events as unknown as Parameters<MemoryStore["bind"]>[0]);

  events.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: { id: "unread-1", remoteJid: pn },
        messageTimestamp: 100,
        message: { conversation: "halo" },
      },
    ],
  } as never);

  expect(store.getChatList(false)[0]?.unreadCount).toBe(1);

  store.markChatRead(pn);
  expect(store.getChatList(false)[0]?.unreadCount).toBe(0);

  // The bug: the reset lived only in memory, so the saved snapshot restored the
  // badge after a restart. Force a snapshot and read it back.
  await store.writeToFile(true);
  const raw = JSON.parse(readFileSync(`sessions/${sessionId}_store.json`, "utf8")) as {
    chats: Array<[string, { unreadCount?: number }]>;
  };
  const saved = raw.chats.find(([jid]) => jid === pn)?.[1];
  expect(saved?.unreadCount).toBe(0);

  await store.destroy();
});

test("a chat update from app-state sync clears the badge", async () => {
  const store = new MemoryStore({ sessionId: "store-unread-sync", autoSaveInterval: 0 });
  const events = new EventEmitter();
  store.bind(events as unknown as Parameters<MemoryStore["bind"]>[0]);

  events.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: { id: "sync-1", remoteJid: pn },
        messageTimestamp: 100,
        message: { conversation: "halo" },
      },
    ],
  } as never);
  expect(store.getChatList(false)[0]?.unreadCount).toBe(1);

  // Reading the chat on the phone reaches the gateway as an app-state patch.
  events.emit("chats.update", [{ id: pn, unreadCount: 0 }] as never);
  expect(store.getChatList(false)[0]?.unreadCount).toBe(0);

  await store.destroy();
  rmSync("sessions/store-unread-sync_store.json", { force: true });
});
