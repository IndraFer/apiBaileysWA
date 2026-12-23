import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFile, utimes, writeFile } from "node:fs/promises";
import * as Baileys from "@whiskeysockets/baileys";
import app from "@/app";
import { useAuthState } from "@/baileys/authState";
import { cleanupOrphanSessionFiles } from "@/baileys/authState/file";
import { resetRedisAuthForPairing } from "@/baileys/authState/redis";
import connectionManager from "@/baileys/connectionManager";
import config from "@/config";
import { setSessionAssignees } from "@/dashboard/auth";
import logger from "@/lib/logger";
import * as redisLib from "@/lib/redis";
import { createApiKey, findApiKeyByToken, revokeApiKey } from "@/services/apiKeys";
import { dashboardIdentityFixture } from "./support/dashboardIdentity";

function request(sessionId: string, action: string, token?: string, body?: unknown) {
  return app.request(`/sessions/${sessionId}/${action}`, {
    method: action === "reconnect" || (action === "pair" && body !== undefined) ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...(token ? { "x-api-key": token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, { incoming: { socket: { remoteAddress: "192.0.2.170" } } });
}

async function until(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(check()).toBe(true);
}

function mockSockets() {
  const sockets: ReturnType<typeof makeSocket>[] = [];
  function makeSocket(options: Parameters<typeof Baileys.default>[0]) {
    const ev = Baileys.makeEventBuffer(logger);
    ev.on("creds.update", (update) => Object.assign(options.auth!.creds, update));
    const pairing = { async request(phone: string): Promise<string> {
      const creds = options.auth!.creds;
      creds.me = { id: `${phone}@s.whatsapp.net` };
      creds.pairingCode = "ABCD1234";
      ev.emit("creds.update", creds);
      return creds.pairingCode;
    } };
    return {
      ev,
      fail: (statusCode: number) => ev.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: Object.assign(new Error("private-fixture-reason"), { output: { statusCode } }), date: new Date() },
      }),
      requestPairingCode: spyOn(pairing, "request"),
      get user() { return options.auth?.creds.me; },
      destroy: async () => { ev.destroy(); },
      logout: async () => {},
    };
  }
  const version = spyOn(Baileys, "fetchLatestBaileysVersion").mockResolvedValue({ version: [2, 3000, 1], isLatest: true });
  const factory = spyOn(Baileys, "default").mockImplementation((options) => {
    const socket = makeSocket(options);
    sockets.push(socket);
    return socket as unknown as ReturnType<typeof Baileys.default>;
  });
  return { sockets, restore() { factory.mockRestore(); version.mockRestore(); } };
}

test("REST recovery accepts only an opted-in key for the exact session even in development", async () => {
  const sessionId = `fixture_${randomUUID()}`;
  const old = { env: config.env, token: config.auth.globalToken };
  const mock = spyOn(connectionManager, "recoverSession").mockResolvedValue({
    state: "connecting", connected: false, reason: null, nextRetryAt: null, pairingMethod: null,
  });
  try {
    config.env = "development";
    config.auth.globalToken = "fixture-legacy-token";
    const regular = await createApiKey({ label: "plain", session: sessionId });
    const recovery = await createApiKey({ label: "recovery", session: sessionId, sessionRecovery: true });
    const global = await createApiKey({ label: "global", scope: "global-send" });
    const wildcard = await createApiKey({ label: "wildcard", session: "*", sessionRecovery: true });
    expect((await request(sessionId, "reconnect")).status).toBe(401);
    for (const token of [regular.token, global.token, wildcard.token, config.auth.globalToken]) {
      expect((await request(sessionId, "reconnect", token)).status).toBe(403);
    }
    expect((await request("other", "reconnect", recovery.token)).status).toBe(403);
    expect((await request(sessionId, "pair", recovery.token, { confirm: false })).status).toBe(400);
    expect(mock).not.toHaveBeenCalled();
    const response = await request(sessionId, "reconnect", recovery.token);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ success: true, data: { state: "connecting" } });
    expect(mock).toHaveBeenCalledWith(sessionId, "reconnect");
  } finally {
    config.env = old.env;
    config.auth.globalToken = old.token;
    mock.mockRestore();
  }
});

test("the dashboard grants session recovery only by explicit admin provisioning", async () => {
  const id = `fixture_${randomUUID()}`;
  const identity = dashboardIdentityFixture();
  identity.start();
  const list = spyOn(connectionManager, "listSessions").mockReturnValue([{ sessionId: id } as ReturnType<typeof connectionManager.listSessions>[number]]);
  try {
    const admin = await identity.sign("recovery-admin", "recovery_admin", "admin");
    const manager = await identity.sign("recovery-manager", "recovery_manager", "manager");
    setSessionAssignees(id, ["recovery-manager"]);
    const provision = (jwt: string) => app.request("/dashboard/api/api-keys", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` },
      body: JSON.stringify({ label: "integration", session: id, sessionRecovery: true }),
    });
    expect((await provision(manager)).status).toBe(403);
    const response = await provision(admin);
    expect(response.status).toBe(201);
    const { data } = await response.json();
    expect(data.key).toMatchObject({ role: "user", sessions: [id], sessionRecovery: true });
    expect(await revokeApiKey(data.key.id)).toBe(true);
    expect((await request(id, "reconnect", data.token)).status).toBe(401);
  } finally {
    list.mockRestore();
    identity.stop();
  }
});

test("REST reconnect preserves stored auth; confirmed re-pair exposes QR and retains identity/config/key", async () => {
  const id = `fixture_${randomUUID()}`;
  const previousAuto = config.baileys.autoConnect;
  config.baileys.autoConnect = true;
  const mock = mockSockets();
  try {
    const account = "628111222333";
    const metadata = { ownerId: "owner", sessionName: "Fixture", webhookEvents: ["messages.upsert"], routing: { handoverAutoResumeHours: 6 } };
    const saved = await useAuthState(id, metadata);
    saved.state.creds.me = { id: `${account}:1@s.whatsapp.net` };
    await saved.saveCreds();
    const store = `sessions/${id}_store.json`;
    await writeFile(store, '{"chats":[],"contacts":[],"messages":{},"groups":[]}');
    const { token } = await createApiKey({ label: "recovery", session: id, sessionRecovery: true });

    const reconnect = await request(id, "reconnect", token);
    expect(await reconnect.json()).toMatchObject({ success: true, data: { state: "connecting" } });
    expect((await useAuthState(id)).state.creds.me?.id).toBe(`${account}:1@s.whatsapp.net`);
    expect((await request(id, "pair", token, { confirm: true })).status).toBe(409);
    await connectionManager.getSession(id).destroy();

    const repair = await request(id, "pair", token, { confirm: true });
    expect(repair.status).toBe(200);
    expect(await repair.json()).toMatchObject({ success: true, data: { state: "pairing" } });
    expect((await useAuthState(id)).state.creds.me).toBeUndefined();
    const stale = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    await utimes(`sessions/md_${id}`, stale, stale);
    expect(cleanupOrphanSessionFiles().removed).not.toContain(`md_${id}`);
    expect(await readFile(store, "utf8")).not.toBe("");
    expect(connectionManager.getSession(id).getSessionMetadata()).toMatchObject({ ...metadata, recoveryAccount: account });
    const recoverySocket = mock.sockets[1];
    await expect(connectionManager.getSession(id).groupFetchAllParticipating()).rejects.toThrow();
    recoverySocket.ev.emit("connection.update", { qr: "test-qr" });
    await until(() => Boolean(connectionManager.getSessionStatus(id).qrCode));
    const qr = await request(id, "qr", token);
    expect(qr.headers.get("Cache-Control")).toBe("no-store");
    expect((await (await request(id, "pair", token)).json()).data).toMatchObject({ pairingMethod: "qr", qrCode: expect.any(String) });
    const ordinary = await createApiKey({ label: "ordinary", session: id });
    expect((await request(id, "qr")).status).toBe(401);
    expect((await request(id, "qr", ordinary.token)).status).toBe(403);
    const detail = await app.request(`/sessions/${id}`, { headers: { "x-api-key": ordinary.token } });
    expect(await detail.json()).toMatchObject({ success: true, data: { qrCode: null } });
    const identity = dashboardIdentityFixture();
    identity.start();
    try {
      const jwt = await identity.sign("recovery-qr-admin", "recovery_qr_admin", "admin");
      const dashboard = await app.request(`/dashboard/api/sessions/${id}`, { headers: { Authorization: `Bearer ${jwt}` } });
      expect(await dashboard.json()).toMatchObject({ success: true, data: { qrCode: null } });
      await expect(connectionManager.reconnectSession(id)).rejects.toThrow("Recovery pairing is already in progress");
    } finally {
      identity.stop();
    }
    expect((await qr.json()).data.qrCode).toStartWith("data:image/png;base64,");
    recoverySocket.ev.emit("creds.update", { account: {}, me: { id: `${account}:2@s.whatsapp.net` } });
    recoverySocket.ev.emit("connection.update", { connection: "open" });
    const status = await request(id, "status", token);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ data: { connected: true, nextRetryAt: null } });
    expect((await useAuthState(id)).state.creds.me?.id).toBe(`${account}:2@s.whatsapp.net`);
    expect((await findApiKeyByToken(token))?.sessionRecovery).toBe(true);
    await connectionManager.getSession(id).destroy();
    await expect(connectionManager.createSession(id, {})).rejects.toThrow("Use session recovery");
    await expect(connectionManager.createSession(id.toUpperCase(), {})).rejects.toThrow("Use session recovery");
    await expect(connectionManager.deleteSession(id.toUpperCase())).rejects.toThrow("exact Session ID");
    expect(mock.sockets).toHaveLength(2);
    await connectionManager.deleteSession(id);
    expect(await findApiKeyByToken(token)).toBeNull();
  } finally {
    await connectionManager.deleteSession(id);
    config.baileys.autoConnect = previousAuto;
    mock.restore();
  }
});

test("REST publishes logout status and provides a private pairing code only for the stored phone", async () => {
  const id = `fixture_${randomUUID()}`;
  const previous = { ...config.baileys };
  Object.assign(config.baileys, { autoConnect: true, maxRetries: 1, reconnectInterval: 10 });
  const mock = mockSockets();
  const received: unknown[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    received.push(await req.json());
    return new Response(null, { status: 204 });
  } });
  const previousOrigins = config.webhook.internalOrigins;
  const previousAllowed = config.webhook.allowedEvents;
  config.webhook.internalOrigins = [...previousOrigins, server.url.origin];
  config.webhook.allowedEvents = new Set(["CONNECTION_UPDATE"]);
  try {
    const phone = "628111222333";
    const auth = await useAuthState(id, { sessionName: "Code fixture", webhookUrl: server.url.href, webhookEvents: ["connection.update"] });
    auth.state.creds.me = { id: `${phone}:1@s.whatsapp.net` };
    await auth.saveCreds();
    const { token } = await createApiKey({ label: "recovery", session: id, sessionRecovery: true });
    const ordinary = await createApiKey({ label: "ordinary", session: id });
    expect((await request(id, "reconnect", token)).status).toBe(200);
    mock.sockets[0].ev.emit("connection.update", { connection: "open" });
    await until(() => received.length === 1);
    mock.sockets[0].fail(Baileys.DisconnectReason.loggedOut);
    await until(() => received.length === 2 && !connectionManager.hasSession(id));
    const offline = await request(id, "status", ordinary.token);
    expect(offline.status).toBe(503);
    expect(await offline.json()).toMatchObject({ data: { state: "pair_required", reason: "logged_out", nextRetryAt: null } });
    expect(received[1]).toMatchObject({ sessionId: id, event: "connection.update", data: {
      connection: "close", state: "pair_required", reason: "logged_out", nextRetryAt: null,
    } });
    expect(JSON.stringify(received)).not.toContain("private-fixture-reason");
    expect(await (await request(id, "reconnect", token)).json()).toMatchObject({ data: { state: "pair_required", reason: "logged_out" } });
    expect(mock.sockets).toHaveLength(1);
    expect((await request(id, "pair", token, { confirm: true, method: "code", phoneNumber: "628999999999" })).status).toBe(400);
    const pairing = await request(id, "pair", token, { confirm: true, method: "code" });
    expect(await pairing.json()).toMatchObject({ data: { state: "pairing", pairingMethod: "code" } });
    const socket = mock.sockets[1];
    socket.ev.emit("connection.update", { qr: "never-emit-this-qr" });
    socket.ev.emit("connection.update", { qr: "duplicate-qr" });
    await until(() => Boolean(connectionManager.getSession(id).pairingCode));
    expect(socket.requestPairingCode).toHaveBeenCalledTimes(1);
    expect(socket.requestPairingCode).toHaveBeenCalledWith(phone);
    expect((await useAuthState(id)).state.creds.me).toBeUndefined();
    const challenge = await request(id, "pair", token);
    expect(challenge.headers.get("Cache-Control")).toBe("no-store");
    expect((await challenge.json()).data).toEqual({ pairingMethod: "code", pairingCode: "ABCD1234" });
    expect((await request(id, "pair", ordinary.token)).status).toBe(403);
    expect((await request("other", "pair", token)).status).toBe(403);
    expect(await (await request(id, "status", ordinary.token)).text()).not.toContain("ABCD1234");
    expect(await (await request(id, "qr", token)).text()).not.toContain("ABCD1234");
    socket.ev.emit("creds.update", { account: {}, me: { id: `${phone}:2@s.whatsapp.net` } });
    socket.ev.emit("connection.update", { isNewLogin: true });
    socket.fail(Baileys.DisconnectReason.restartRequired);
    await until(() => mock.sockets.length === 3 && received.length === 3);
    expect(received[2]).toMatchObject({ data: { state: "retry_scheduled", reason: "restart_required", nextRetryAt: expect.any(Number) } });
    expect((await request(id, "pair", token)).status).toBe(409);
    expect((await useAuthState(id)).state.creds.me?.id).toBe(`${phone}:2@s.whatsapp.net`);
    expect(mock.sockets[2].requestPairingCode).not.toHaveBeenCalled();
    mock.sockets[2].ev.emit("connection.update", { connection: "open" });
    await until(() => received.length === 4);
    expect(received[3]).toMatchObject({ data: { state: "connected", reason: null } });
    expect(JSON.stringify(received)).not.toMatch(/ABCD1234|never-emit-this-qr/);
    expect(connectionManager.getSession(id).pairingCode).toBeNull();
    expect((await request(id, "pair", token)).status).toBe(409);
    expect((await useAuthState(id)).state.creds.pairingCode).toBeUndefined();
  } finally {
    await connectionManager.deleteSession(id);
    server.stop(true);
    config.webhook.internalOrigins = previousOrigins;
    config.webhook.allowedEvents = previousAllowed;
    Object.assign(config.baileys, previous);
    mock.restore();
  }
});

test("a rejected pairing code leaves no challenge and permits a confirmed QR fallback", async () => {
  const id = `fixture_${randomUUID()}`;
  const previous = config.baileys.autoConnect;
  config.baileys.autoConnect = true;
  const mock = mockSockets();
  try {
    const auth = await useAuthState(id, { sessionName: "Rejected code fixture" });
    auth.state.creds.me = { id: "628111222333@s.whatsapp.net" };
    await auth.saveCreds();
    const { token } = await createApiKey({ label: "recovery", session: id, sessionRecovery: true });
    expect((await request(id, "pair", token, { confirm: true, method: "code" })).status).toBe(200);
    mock.sockets[0].requestPairingCode.mockRejectedValueOnce(new Error("WA rejected the request"));
    mock.sockets[0].ev.emit("connection.update", { qr: "fixture-qr" });
    await until(() => !connectionManager.hasSession(id));
    expect(await (await request(id, "status", token)).json()).toMatchObject({ data: { state: "pair_required", reason: "pairing_code_failed" } });
    expect((await request(id, "pair", token)).status).toBe(409);
    expect((await useAuthState(id)).state.creds.me).toBeUndefined();
    expect(await (await request(id, "pair", token, { confirm: true, method: "qr" })).json()).toMatchObject({ data: { state: "pairing", pairingMethod: "qr" } });
  } finally {
    await connectionManager.deleteSession(id);
    config.baileys.autoConnect = previous;
    mock.restore();
  }
});

test("a LID-only saved account does not authorize rotation or start a socket", async () => {
  const id = `fixture_${randomUUID()}`;
  const mock = mockSockets();
  try {
    const old = await useAuthState(id, { sessionName: "LID Fixture" });
    old.state.creds.me = { id: "628111222333:2@lid" };
    await old.saveCreds();
    const { token } = await createApiKey({ label: "recovery", session: id, sessionRecovery: true });
    const result = await request(id, "pair", token, { confirm: true });
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ code: "SESSION_IDENTITY_UNVERIFIED" });
    expect((await useAuthState(id)).state.creds.me?.id).toBe("628111222333:2@lid");
    expect(mock.sockets).toHaveLength(0);
  } finally {
    await connectionManager.deleteSession(id);
    mock.restore();
  }
});

test("explicit deletion leaves a session intact when Redis key revocation cannot be confirmed", async () => {
  const id = `fixture_${randomUUID()}`;
  const { enabled } = config.redis;
  const redis = spyOn(redisLib, "getRedis").mockReturnValue(null);
  try {
    const auth = await useAuthState(id, { sessionName: "Protected fixture" });
    auth.state.creds.me = { id: "628111222333@s.whatsapp.net" };
    await auth.saveCreds();
    const { token } = await createApiKey({ label: "recovery", session: id, sessionRecovery: true });
    config.redis.enabled = true;
    await expect(connectionManager.deleteSession(id)).rejects.toThrow("revocation was not confirmed");
    expect(await findApiKeyByToken(token)).not.toBeNull();
    expect((await useAuthState(id)).state.creds.me?.id).toBe("628111222333@s.whatsapp.net");
  } finally {
    config.redis.enabled = enabled;
    redis.mockRestore();
    await connectionManager.deleteSession(id);
  }
});

test("Redis re-pair replaces only the named auth hash and retains pinned metadata", async () => {
  const calls: unknown[][] = [];
  const transaction = {
    del(key: string) { calls.push(["del", key]); return this; },
    hSet(key: string, field: string, value: string) { calls.push(["hSet", key, field, JSON.parse(value)]); return this; },
    async exec() { calls.push(["exec"]); return [1, 1]; },
  };
  const redis = spyOn(redisLib, "getRedis").mockReturnValue({ isReady: true, multi: () => transaction } as unknown as NonNullable<ReturnType<typeof redisLib.getRedis>>);
  try {
    const metadata = { sessionName: "Fixture", recoveryAccount: "628111222333" };
    const hash = "@baileys-wa-api:connections:fixture:authState";
    await resetRedisAuthForPairing("fixture", metadata);
    expect(calls).toEqual([["del", hash], ["hSet", hash, "metadata", metadata], ["exec"]]);
    redis.mockReturnValue(null);
    await expect(resetRedisAuthForPairing("fixture", metadata)).rejects.toThrow("Redis is not available");
    expect(calls).toHaveLength(3);
  } finally {
    redis.mockRestore();
  }
});
