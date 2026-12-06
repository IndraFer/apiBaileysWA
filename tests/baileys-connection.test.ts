import { afterEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import * as Baileys from "@whiskeysockets/baileys";
import * as authState from "@/baileys/authState";
import { BaileysConnection } from "@/baileys/connection";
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
) {
  const originalConfig = { ...config.baileys };
  Object.assign(config.baileys, { autoConnect, maxRetries: 1, reconnectInterval: 1 });
  const saveCreds = spyOn({ save: async () => {} }, "save");
  const auth = spyOn(authState, "useAuthState").mockResolvedValue({
    state: { creds: Baileys.initAuthCreds(), keys: { get: () => ({}), set: () => {} } },
    saveCreds,
  });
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
    retried: retried.promise,
    onClosed: onClosed.promise,
    onConnectionClose,
  };
}

function fakeSocket(settings: Parameters<typeof Baileys.default>[0], emitQr: boolean) {
  const ev = Baileys.makeEventBuffer(logger);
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
    waitForConnectionUpdate: Baileys.bindWaitForConnectionUpdate(ev),
    requestPairingCode: async () => "ABCD1234",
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
