import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import * as Baileys from "@whiskeysockets/baileys";
import * as authState from "@/baileys/authState";
import { BaileysConnection } from "@/baileys/connection";
import connectionManager from "@/baileys/connectionManager";
import chatRoutes from "@/routes/chat";
import { createApiKey } from "@/services/apiKeys";
import config from "@/config";
import logger from "@/lib/logger";

const makeWASocket = Baileys.default;
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture(
  autoConnect: boolean,
  options: ConstructorParameters<typeof BaileysConnection>[1] = {},
  paired = false,
) {
  const originalConfig = { ...config.baileys };
  Object.assign(config.baileys, { autoConnect, maxRetries: 1, reconnectInterval: 1 });
  const saveCreds = spyOn({ save: async () => {} }, "save");
  const clearState = spyOn({ clear: async () => {} }, "clear");
  const authResult = {
    state: {
      creds: { ...Baileys.initAuthCreds(), registered: paired },
      keys: { get: () => ({}), set: () => {} },
    },
    saveCreds,
    clearState,
  };
  const auth = spyOn(authState, "useAuthState").mockResolvedValue(authResult);
  const version = spyOn(Baileys, "fetchLatestBaileysVersion").mockResolvedValue({
    version: [2, 3000, 1],
    isLatest: true,
  });
  const sockets: ReturnType<typeof fakeSocket>[] = [];
  const retried = Promise.withResolvers<void>();
  const onClosed = Promise.withResolvers<void>();
  const onConnectionClose = spyOn({ close: () => onClosed.resolve() }, "close");
  const socketFactory = spyOn(Baileys, "default").mockImplementation((settings) => {
    const socket = fakeSocket(settings, sockets.length === 0 && !!options.usePairingCode);
    sockets.push(socket);
    if (sockets.length === 2) retried.resolve();
    return socket as unknown as ReturnType<typeof Baileys.default>;
  });
  const connection = new BaileysConnection(`fixture-socket-${randomUUID()}`, {
    ...options,
    onConnectionClose,
  });
  cleanups.push(() => {
    Object.assign(config.baileys, originalConfig);
    auth.mockRestore();
    version.mockRestore();
    socketFactory.mockRestore();
  });
  cleanups.push(async () => {
    connection.markDeleted();
    await connection.destroy();
  });
  return {
    connection,
    sockets,
    socketFactory,
    saveCreds,
    clearState,
    retried: retried.promise,
    onClosed: onClosed.promise,
    onConnectionClose,
  };
}

function fakeSocket(settings: Parameters<typeof Baileys.default>[0], emitQr: boolean) {
  const ev = Baileys.makeEventBuffer(logger);
  ev.on("creds.update", (update) => Object.assign(settings.auth?.creds ?? {}, update));
  const opening = Promise.withResolvers<void>();
  const connect = spyOn(
    {
      start: () => {
        ev.emit("creds.update", {});
        if (emitQr) ev.emit("connection.update", { qr: "fixture-qr" });
        return opening.promise;
      },
    },
    "start",
  );
  return {
    settings,
    ev,
    connect,
    authState: settings.auth!,
    sendPresenceUpdate: jest.fn(async (_type: Baileys.WAPresence, _jid?: string) => {}),
    waitForConnectionUpdate: Baileys.bindWaitForConnectionUpdate(ev),
    requestPairingCode: async () => "ABCD1234",
    signalRepository: {
      lidMapping: {
        getPNsForLIDs: async (
          _lids: string[],
        ): Promise<Array<{ lid: string; pn: string }> | null> => null,
      },
    },
    destroy: spyOn(
      {
        release: async () => {
          ev.destroy();
        },
      },
      "release",
    ),
    fail: (statusCode: number) => {
      const error = Object.assign(new Error("Fixture disconnected"), { output: { statusCode } });
      ev.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error, date: new Date() },
      });
      if (settings.autoConnect === false) opening.reject(error);
    },
  };
}

test("destroying a socket does not delete saved auth state", async () => {
  const { connection, clearState } = fixture(true);
  await connection.connect();
  await connection.destroy();
  expect(clearState).not.toHaveBeenCalled();
});

test("pending recovery refuses a different phone even if the socket emits open", async () => {
  const { connection, sockets, saveCreds, onClosed } = fixture(true, { recoveryAccount: "628111111111", recoveryPairingMethod: "qr" });
  await connection.connect();
  const socket = sockets[0];
  socket.ev.emit("connection.update", { qr: "fixture-qr" });
  socket.ev.emit("creds.update", { account: {}, me: { id: "628222222222:2@s.whatsapp.net" } });
  socket.ev.emit("connection.update", { connection: "open" });
  await onClosed;
  expect(connection.isConnected).toBe(false);
  expect(connection.qrCode).toBeNull();
  expect(saveCreds).not.toHaveBeenCalled();
});

test("recovery opens and saves only after the pinned phone is reported", async () => {
  const { connection, sockets, saveCreds } = fixture(true, { recoveryAccount: "628111111111", recoveryPairingMethod: "qr" });
  await connection.connect();
  const socket = sockets[0];
  socket.ev.emit("creds.update", {});
  expect(saveCreds).not.toHaveBeenCalled();
  socket.ev.emit("creds.update", { account: {}, me: { id: "628111111111:7@s.whatsapp.net" } });
  socket.ev.emit("connection.update", { connection: "open" });
  expect(connection.isConnected).toBe(true);
  expect(saveCreds).toHaveBeenCalledTimes(1);
});

test("gateway leaves socket startup to Baileys in automatic mode", async () => {
  const { connection, sockets } = fixture(true);
  expect(await connection.connect()).toEqual({});
  expect(sockets[0]?.settings.autoConnect).toBe(true);
  expect(sockets[0]?.settings.reconnect).toBeUndefined();
  expect(sockets[0]?.connect).not.toHaveBeenCalled();
});

test("explicit startup attaches listeners before the first QR and does not await login", async () => {
  const { connection, sockets, saveCreds } = fixture(false, {
    usePairingCode: true,
    phoneNumber: "628111111111",
  });
  expect(await connection.connect()).toEqual({ pairingCode: "ABCD1234" });
  expect(connection.isConnected).toBe(false);
  expect(sockets[0]?.settings.autoConnect).toBe(false);
  expect(sockets[0]?.settings.reconnect).toBe(false);
  expect(sockets[0]?.connect).toHaveBeenCalledTimes(1);
  expect(saveCreds).toHaveBeenCalledTimes(1);
});

test.each([true, false])(
  "autoConnect=%s uses only the gateway retry budget and disposes old sockets",
  async (autoConnect) => {
    const { connection, sockets, retried, onClosed, onConnectionClose } = fixture(autoConnect);
    const explicitStarts = autoConnect ? 0 : 1;
    await connection.connect();
    expect(sockets[0]?.connect).toHaveBeenCalledTimes(explicitStarts);
    sockets[0]?.fail(Baileys.DisconnectReason.connectionLost);
    await retried;
    expect(sockets[0]?.destroy).toHaveBeenCalledTimes(1);
    expect(sockets[1]?.connect).toHaveBeenCalledTimes(explicitStarts);
    sockets[1]?.fail(Baileys.DisconnectReason.connectionLost);
    await onClosed;
    expect(sockets).toHaveLength(2);
    expect(sockets[1]?.destroy).toHaveBeenCalledTimes(1);
    expect(onConnectionClose).toHaveBeenCalledTimes(1);
  },
);

const nativeSetImmediate = setImmediate;
const minute = 60_000;

async function advance(ms: number) {
  if (ms > 0) jest.advanceTimersByTime(ms);
  // Let the async auth and on-disk store checks complete using real I/O.
  for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => nativeSetImmediate(resolve));
}

test.each([[0, 12_000], [0.99999, 18_000]])("stale browser typing expires within the configured range (draw %s)", async (draw, expiryMs) => {
  jest.useFakeTimers();
  cleanups.push(() => { jest.useRealTimers(); });
  const random = spyOn(Math, "random").mockReturnValue(draw);
  cleanups.push(() => { random.mockRestore(); });
  const { connection, sockets } = fixture(true);
  const saved = { ...config.humanize };
  Object.assign(config.humanize, { presenceOfflineMinMs: 1_000, presenceOfflineMaxMs: 1_000 });
  cleanups.push(() => { Object.assign(config.humanize, saved); });
  await connection.connect();
  const socket = sockets[0];
  socket.authState.creds.me = { id: "628111111111@s.whatsapp.net" };
  socket.ev.emit("connection.update", { connection: "open" });
  const browser = "628222222222@s.whatsapp.net";
  const otherRoom = "628333333333@s.whatsapp.net";
  const lookup = spyOn(connectionManager, "getSession").mockReturnValue(connection);
  const exists = spyOn(connectionManager, "hasSession").mockReturnValue(true);
  cleanups.push(() => { lookup.mockRestore(); exists.mockRestore(); });
  const { token } = await createApiKey({ session: connection.sessionId, label: "presence fixture" });
  const presence = (type: string, jid: string) => chatRoutes.request(`/${connection.sessionId}/presence`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": token },
    body: JSON.stringify({ type, jid }),
  });
  expect((await presence("composing", browser)).status).toBe(200);
  await advance(500);
  expect((await presence("recording", otherRoom)).status).toBe(200);
  await advance(expiryMs - 501);
  expect(socket.sendPresenceUpdate.mock.calls).toEqual([["composing", browser], ["recording", otherRoom]]);
  await advance(1);
  expect(socket.sendPresenceUpdate.mock.calls).toEqual([["composing", browser], ["recording", otherRoom], ["paused", browser]]);
  expect((await presence("paused", otherRoom)).status).toBe(200);
  expect(socket.sendPresenceUpdate.mock.calls.slice(-2)).toEqual([["paused", otherRoom], ["unavailable"]]);
  expect(connection.isConnected).toBe(true);
  expect(socket.destroy).not.toHaveBeenCalled();
});

test("typing renewals extend the lease, and reconnect starts a fresh idle timer", async () => {
  jest.useFakeTimers();
  cleanups.push(() => { jest.useRealTimers(); });
  const { connection, sockets } = fixture(true);
  const saved = { ...config.humanize };
  Object.assign(config.humanize, { presenceOfflineMinMs: 15_000, presenceOfflineMaxMs: 15_000 });
  cleanups.push(() => { Object.assign(config.humanize, saved); });
  await connection.connect();
  const first = sockets[0];
  first.authState.creds.me = { id: "628111111111@s.whatsapp.net" };
  first.ev.emit("connection.update", { connection: "open" });
  const jid = "628222222222@s.whatsapp.net";
  await connection.sendPresenceUpdate("composing", jid);
  await advance(8_000);
  await connection.sendPresenceUpdate("composing", jid);
  await advance(4_000);
  expect(first.sendPresenceUpdate.mock.calls).toEqual([["composing", jid], ["composing", jid]]);
  first.fail(Baileys.DisconnectReason.connectionLost);
  await advance(0);
  await advance(1);
  const second = sockets[1];
  second.ev.emit("connection.update", { connection: "open" });
  await advance(14_999);
  expect(second.sendPresenceUpdate).not.toHaveBeenCalled();
  await advance(1);
  expect(second.sendPresenceUpdate.mock.calls).toEqual([["unavailable"]]);
  expect(first.sendPresenceUpdate).toHaveBeenCalledTimes(2);
  expect(connection.isConnected).toBe(true);
});

test.each([true, false])(
  "paired socket uses sequential 30/60/90-minute retry gaps (autoConnect=%s)",
  async (autoConnect) => {
    jest.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
    cleanups.push(() => {
      jest.useRealTimers();
    });
    const { connection, sockets, onClosed } = fixture(autoConnect, {}, true);
    config.baileys.maxRetries = 5;
    await connection.connect();
    for (const gap of [1, 1, 1, 1, 1, 30 * minute, 60 * minute, 90 * minute]) {
      const count = sockets.length;
      sockets.at(-1)?.fail(Baileys.DisconnectReason.connectionLost);
      await advance(0);
      expect(connection.nextRetryAt).toBe(Date.now() + gap);
      expect(connection.sessionHealth).toMatchObject({ state: "retry_scheduled", reason: "connection_lost" });
      await advance(gap - 1);
      expect(sockets).toHaveLength(count);
      await advance(1);
      expect(sockets).toHaveLength(count + 1);
    }
    sockets.at(-1)?.fail(Baileys.DisconnectReason.connectionLost);
    await onClosed;
    expect(connection.nextRetryAt).toBeNull();
    expect(sockets).toHaveLength(9);
  },
);

test("successful reconnect resets the retry budget; logout stops future attempts", async () => {
  jest.useFakeTimers();
  cleanups.push(() => {
    jest.useRealTimers();
  });
  const { connection, sockets, onClosed } = fixture(false, {}, true);
  await connection.connect();
  sockets.at(-1)?.fail(Baileys.DisconnectReason.connectionLost);
  await advance(0);
  await advance(1);
  sockets.at(-1)?.fail(Baileys.DisconnectReason.unavailableService);
  await advance(0);
  expect(connection.nextRetryAt).toBe(Date.now() + 30 * minute);
  await advance(30 * minute);
  sockets.at(-1)?.ev.emit("connection.update", { connection: "open" });
  await advance(0);
  expect(connection.isConnected).toBe(true);
  sockets.at(-1)?.fail(Baileys.DisconnectReason.connectionLost);
  await advance(0);
  expect(connection.nextRetryAt).toBe(Date.now() + 1);
  await advance(1);
  sockets.at(-1)?.fail(Baileys.DisconnectReason.loggedOut);
  await onClosed;
  await advance(180 * minute);
  expect(sockets).toHaveLength(4);
  expect(connection.nextRetryAt).toBeNull();
});

test("a failed long retry keeps its budget and destroying the session cancels the next retry", async () => {
  jest.useFakeTimers();
  cleanups.push(() => {
    jest.useRealTimers();
  });
  const { connection, sockets, socketFactory, onConnectionClose } = fixture(true, {}, true);
  await connection.connect();
  sockets.at(-1)?.fail(Baileys.DisconnectReason.connectionLost);
  await advance(0);
  await advance(1);
  sockets.at(-1)?.fail(Baileys.DisconnectReason.connectionLost);
  await advance(0);
  socketFactory.mockImplementationOnce(() => {
    throw new Error("Startup failed");
  });
  await advance(30 * minute);
  expect(connection.nextRetryAt).toBe(Date.now() + 60 * minute);
  expect(onConnectionClose).not.toHaveBeenCalled();
  connection.markDeleted();
  await connection.destroy();
  await advance(180 * minute);
  expect(connection.nextRetryAt).toBeNull();
  expect(socketFactory).toHaveBeenCalledTimes(3);
  expect(onConnectionClose).toHaveBeenCalledTimes(1);
});

test("incoming message webhook includes only verified direct contact numbers and preserves WA keys", async () => {
  const received = Promise.withResolvers<Record<string, unknown>>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      received.resolve(await req.json());
      return new Response("ok");
    },
  });
  const previous = {
    blockInternal: config.webhook.blockInternal,
    allowedEvents: config.webhook.allowedEvents,
  };
  Object.assign(config.webhook, {
    blockInternal: false,
    allowedEvents: new Set(["MESSAGES_UPSERT"]),
  });
  cleanups.push(() => {
    Object.assign(config.webhook, previous);
    server.stop(true);
  });
  const { connection, sockets } = fixture(true, {
    webhookUrl: `http://127.0.0.1:${server.port}`,
    webhookSecret: "fixture-webhook-signature",
    autoReadMessages: false,
    includeMedia: false,
  });
  await connection.connect();
  const mapped = "111111111111111@lid";
  const unknown = "222222222222222@lid";
  const paired = "333333333333333@lid";
  const pn = "628123456789@s.whatsapp.net";
  sockets[0]!.signalRepository.lidMapping.getPNsForLIDs = async (lids) => {
    expect(lids).toEqual([mapped, unknown]);
    return [{ lid: mapped, pn: "628999888777:0@s.whatsapp.net" }];
  };
  const keys = [
    { id: "sig-map", remoteJid: mapped, fromMe: false },
    { id: "no-map", remoteJid: unknown, fromMe: false },
    { id: "packet-map", remoteJid: paired, remoteJidAlt: pn, fromMe: false },
    { id: "phone", remoteJid: pn, fromMe: false },
    { id: "group", remoteJid: "123@g.us", participant: mapped, fromMe: false },
    { id: "out", remoteJid: mapped, fromMe: true },
  ];
  sockets[0]!.ev.emit("messages.upsert", {
    type: "notify",
    messages: keys.map((key) => ({
      key,
      message: { conversation: "fixture" },
      messageTimestamp: 100,
    })),
  });
  const payload = await received.promise;
  expect(payload).toMatchObject({
    event: "messages.upsert",
    data: { messages: keys.map((key) => ({ key })) },
    extra: {
      contacts: [
        { messageId: "sig-map", jid: mapped, phoneNumber: "628999888777" },
        { messageId: "no-map", jid: unknown, phoneNumber: null },
        { messageId: "packet-map", jid: paired, phoneNumber: "628123456789" },
        { messageId: "phone", jid: pn, phoneNumber: "628123456789" },
      ],
    },
  });
});

test("buffered and native reactions deliver once under messages.reaction", async () => {
  const received: Array<{ event: string; data: unknown }> = [];
  const [added, removed, decrypted] = Array.from({ length: 3 }, () =>
    Promise.withResolvers<void>(),
  ) as [PromiseWithResolvers<void>, PromiseWithResolvers<void>, PromiseWithResolvers<void>];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      received.push(await req.json());
      [added, removed, decrypted][received.length - 1]?.resolve();
      return new Response("ok");
    },
  });
  const previous = {
    blockInternal: config.webhook.blockInternal,
    allowedEvents: config.webhook.allowedEvents,
  };
  Object.assign(config.webhook, {
    blockInternal: false,
    allowedEvents: new Set(["MESSAGES_REACTION"]),
  });
  cleanups.push(() => {
    Object.assign(config.webhook, previous);
    server.stop(true);
  });
  const { connection, sockets } = fixture(true, {
    webhookUrl: `http://127.0.0.1:${server.port}`,
    webhookSecret: "fixture-webhook-signature",
    webhookEvents: ["messages.reaction"],
    autoReadMessages: false,
  });
  await connection.connect();
  const ev = sockets[0]!.ev;
  const jid = "628123456789@s.whatsapp.net";
  const target = { id: "target", remoteJid: jid, fromMe: true };
  const author = { id: "reaction-carrier", remoteJid: jid, fromMe: false };
  ev.buffer();
  ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      { key: target, message: { conversation: "Original" }, messageTimestamp: 100 },
      {
        key: author,
        message: { reactionMessage: { key: target, text: "👍" } },
        messageTimestamp: 101,
      },
    ],
  });
  ev.emit("messages.reaction", [{ key: target, reaction: { key: author, text: "👍" } }]);
  ev.flush();
  // The event buffer folds the native reaction into the original upsert.
  await added.promise;
  ev.emit("messages.reaction", [{ key: target, reaction: { key: author, text: "👍" } }]);
  ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      { key: { ...author, id: "remove" }, message: { reactionMessage: { key: target, text: "" } } },
    ],
  });
  await removed.promise;
  const encryptedKey = { ...author, id: "enc-reaction" };
  ev.buffer();
  ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      { key: target, message: { conversation: "Original" } },
      { key: encryptedKey, message: { encReactionMessage: { targetMessageKey: target } } },
    ],
  });
  ev.emit("messages.reaction", [{ key: target, reaction: { key: encryptedKey, text: "💚" } }]);
  ev.flush();
  await decrypted.promise;
  expect(received.map((event) => event.event)).toEqual(Array(3).fill("messages.reaction"));
  expect(received[0]?.data).toEqual([{ key: target, reaction: { key: author, text: "👍" } }]);
  expect(received[1]?.data).toEqual([
    { key: target, reaction: { key: { ...author, id: "remove" }, text: "" } },
  ]);
  expect(received[2]?.data).toEqual([{ key: target, reaction: { key: encryptedKey, text: "💚" } }]);
});

test("a real Baileys socket closing before QR settles pairing without an extra retry", async () => {
  const { connection, socketFactory, onClosed } = fixture(false, {
    usePairingCode: true,
    phoneNumber: "628111111111",
  });
  config.baileys.maxRetries = 0;
  let transportOpens = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, listener) {
      if (!listener.upgrade(req)) return new Response(null, { status: 400 });
    },
    websocket: {
      open(ws) {
        transportOpens++;
        ws.close();
      },
      message() {},
    },
  });
  cleanups.unshift(() => server.stop(true));
  socketFactory.mockImplementation((settings) =>
    makeWASocket({ ...settings, waWebSocketUrl: `ws://127.0.0.1:${server.port}` }),
  );
  expect(await connection.connect()).toEqual({});
  await onClosed;
  expect(transportOpens).toBe(1);
  expect(socketFactory).toHaveBeenCalledTimes(1);
});
