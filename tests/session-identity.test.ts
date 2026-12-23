import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import * as authState from "@/baileys/authState";
import { BaileysConnection } from "@/baileys/connection";
import connectionManager from "@/baileys/connectionManager";
import config from "@/config";
import dashboardApi from "@/dashboard/api";
import eventBus from "@/dashboard/eventBus";
import { dashboardUserStore } from "@/dashboard/userStore";
import * as sessionOwners from "@/dashboard/sessionOwners";
import chatRoutes from "@/routes/chat";
import messageRoutes from "@/routes/messages";
import sessionRoutes from "@/routes/session";
import * as apiKeys from "@/services/apiKeys";
import { dashboardIdentityFixture } from "./support/dashboardIdentity";

const identity = dashboardIdentityFixture();
beforeEach(identity.start);
afterEach(identity.stop);

async function dashboardHeaders(role: "admin" | "manager" | "assistant") {
  const jwt = await identity.sign(`fixture-${role}`, "fixture", role);
  return { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" };
}

function jsonRequest(headers: Record<string, string>, body: unknown) {
  return { method: "POST", headers, body: JSON.stringify(body) };
}

test("dashboard managers can create the same display name without proposing an ID", async () => {
  const create = spyOn(connectionManager, "createSession").mockResolvedValue({ qrCode: "fixture" });
  const owner = spyOn(sessionOwners, "setSessionOwner").mockResolvedValue(undefined);
  const headers = { ...(await dashboardHeaders("manager")), "x-request-id": "fixture" };
  const admin = await dashboardHeaders("admin");
  const name = `Pesan WA ${randomUUID()}`;
  try {
    const first = await dashboardApi.request(
      "/sessions",
      jsonRequest(admin, { sessionName: name }),
    );
    const second = await dashboardApi.request(
      "/sessions",
      jsonRequest(headers, { sessionName: name, sessionId: "ignored", freshAuth: true }),
    );
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const { data: a } = await first.json();
    const { data: b } = await second.json();
    expect(a.sessionId).not.toBe(b.sessionId);
    expect(b.sessionId).not.toBe("ignored");
    expect(create.mock.calls.map(([id, options]) => [id, options.sessionName])).toEqual([
      [a.sessionId, name],
      [b.sessionId, name],
    ]);
    expect(owner).toHaveBeenCalledWith(b.sessionId, "fixture-manager");
    const existing = await dashboardApi.request(
      `/sessions/${a.sessionId}`,
      jsonRequest(headers, {}),
    );
    const absent = await dashboardApi.request("/sessions/does-not-exist", jsonRequest(headers, {}));
    expect(existing.status).toBe(403);
    expect(absent.status).toBe(403);
    expect(await existing.json()).toEqual(await absent.json());
    expect(create).toHaveBeenCalledTimes(2);
  } finally {
    create.mockRestore();
    owner.mockRestore();
  }
});

test("Pair reopens an unpaired session with its saved name; renaming keeps its ID and settings", async () => {
  const sessionId = `unpaired-${randomUUID()}`;
  const path = `/sessions/${sessionId}`;
  const admin = await dashboardHeaders("admin");
  const known = spyOn(authState, "listKnownSessions").mockResolvedValue([
    {
      id: sessionId,
      paired: false,
      metadata: { sessionName: "Original Name", syncFullHistory: true },
    },
  ]);
  const connect = spyOn(BaileysConnection.prototype, "connect").mockResolvedValue({
    qrCode: "fixture",
  });
  const logout = spyOn(BaileysConnection.prototype, "logout").mockImplementation(function (
    this: BaileysConnection,
  ) {
    return this.destroy();
  });
  const persist = spyOn(authState, "updateSessionMetadata").mockResolvedValue(undefined);
  const deleteAuth = spyOn(authState, "deleteAuthState").mockResolvedValue(undefined);
  const revoke = spyOn(apiKeys, "revokeApiKeysForSession").mockResolvedValue(0);
  try {
    expect(connectionManager.hasSession(sessionId)).toBe(false);
    const paired = await dashboardApi.request(`${path}/reconnect`, jsonRequest(admin, {}));
    expect(paired.status).toBe(200);
    expect((await paired.json()).data.qrCode).toBe("fixture");
    expect(connectionManager.getSession(sessionId).getOptions().sessionName).toBe("Original Name");
    const renamed = await dashboardApi.request(`${path}/settings`, {
      ...jsonRequest(admin, { sessionName: "New Name" }),
      method: "PATCH",
    });
    expect(renamed.status).toBe(200);
    expect(persist).toHaveBeenCalledWith(
      sessionId,
      expect.objectContaining({
        sessionName: "New Name",
        syncFullHistory: true,
      }),
    );
    const list = await dashboardApi.request("/sessions", { headers: admin });
    const { data } = await list.json();
    expect(
      data.find((session: { sessionId: string }) => session.sessionId === sessionId),
    ).toMatchObject({
      sessionName: "New Name",
      paired: false,
    });
  } finally {
    if (connectionManager.hasSession(sessionId)) await connectionManager.deleteSession(sessionId);
    known.mockRestore();
    connect.mockRestore();
    logout.mockRestore();
    persist.mockRestore();
    deleteAuth.mockRestore();
    revoke.mockRestore();
  }
});

test("clearing a session webhook URL removes both signing secrets while a blank secret alone keeps them", async () => {
  const id = `webhook-${randomUUID()}`;
  const url = "https://example.com/webhook";
  const secrets = {
    webhookSecret: "current-webhook-fixture",
    webhookSecretPrevious: "previous-webhook-fixture",
    webhookSecretPreviousExpiresAt: Date.now() + 60_000,
  };
  const session = new BaileysConnection(id, { webhookUrl: url, ...secrets });
  const getSession = spyOn(connectionManager, "getSession").mockReturnValue(session);
  const persist = spyOn(authState, "updateSessionMetadata").mockResolvedValue(undefined);
  const headers = await dashboardHeaders("admin");
  const path = `/sessions/${id}/webhook`;
  const save = (body: unknown) =>
    dashboardApi.request(path, {
      ...jsonRequest(headers, body),
      method: "PUT",
    });
  try {
    expect(
      (await save({ webhookUrl: url, webhookSecret: "", events: ["messages.upsert"] })).status,
    ).toBe(200);
    expect(session.getOptions()).toMatchObject(secrets);
    expect(persist).toHaveBeenLastCalledWith(id, expect.objectContaining(secrets));

    const malformed = await dashboardApi.request(path, { headers, method: "PUT", body: "{" });
    expect(malformed.status).toBe(400);
    expect(session.getOptions().webhookUrl).toBe(url);
    expect(persist).toHaveBeenCalledTimes(1);

    persist.mockRejectedValueOnce(new Error("Test persistence failure"));
    expect((await save({ webhookUrl: "" })).status).toBe(500);
    expect(session.getOptions()).toMatchObject({ webhookUrl: url, ...secrets });

    const cleared = await save({ webhookUrl: "  ", webhookSecret: "must-not-be-saved" });
    expect(cleared.status).toBe(200);
    expect((await cleared.json()).data).toMatchObject({
      hasWebhookSecret: false,
      webhookSecretLast4: "",
    });
    expect(session.getOptions().webhookUrl).toBe("");
    const saved = JSON.parse(JSON.stringify(persist.mock.calls.at(-1)?.[1]));
    for (const key of Object.keys(secrets)) {
      expect(saved).not.toHaveProperty(key);
      expect(session.getOptions()[key as keyof typeof secrets]).toBeUndefined();
    }
  } finally {
    getSession.mockRestore();
    persist.mockRestore();
  }
});

test("unified send timeout holds its slot and a matching request replays the actual result", async () => {
  const session = `send-${randomUUID()}`;
  const credential = `fixture-${randomUUID()}`;
  const { promise, resolve } = Promise.withResolvers<{ key: { id: string } }>();
  const entered = Promise.withResolvers<void>();
  const old = { ...config.send };
  config.send.timeoutMs = 30;
  config.send.maxConcurrent = 1;
  const lookup = spyOn(apiKeys, "findApiKeyByToken").mockResolvedValue({ id: credential, label: "fixture", role: "user", sessions: [session] });
  const status = spyOn(connectionManager, "getSessionStatus").mockReturnValue({ exists: true, connected: true, user: null, qrCode: null });
  const conn = spyOn(connectionManager, "getSession").mockReturnValue({
    sendMessage: () => { entered.resolve(); return promise; },
  } as unknown as ReturnType<typeof connectionManager.getSession>);
  const key = randomUUID();
  const send = (idempotencyKey: string, messages = "original") => messageRoutes.request("/", jsonRequest({
    Authorization: `Bearer ${credential}`, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey,
  }, { receiver: "12345@lid", messages }));
  try {
    const original = send(key);
    await entered.promise;
    const timedOut = await original;
    expect(timedOut.status).toBe(504);
    expect(await timedOut.json()).toMatchObject({ code: "SEND_TIMEOUT", retryable: false, details: { delivery: "unknown" } });
    const duplicate = await send(key);
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ code: "SEND_PENDING" });
    const conflict = await send(key, "different");
    expect(await conflict.json()).toMatchObject({ code: "IDEMPOTENCY_CONFLICT", retryable: false });
    expect((await send(randomUUID())).status).toBe(429);
    expect(conn).toHaveBeenCalledTimes(1);
    resolve({ key: { id: "settled-send" } });
    await promise;
    await new Promise<void>((done) => setImmediate(done));
    const replay = await send(key);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ data: { messageId: "settled-send" } });
    expect(conn).toHaveBeenCalledTimes(1);
  } finally {
    resolve({ key: { id: "cleanup" } });
    Object.assign(config.send, old);
    lookup.mockRestore();
    status.mockRestore();
    conn.mockRestore();
  }
});

test("a unified send that times out before reaching the socket never sends late", async () => {
  const session = `preflight-${randomUUID()}`;
  const token = `fixture-${randomUUID()}`;
  const preflight = Promise.withResolvers<boolean>();
  const timeout = config.send.timeoutMs;
  config.send.timeoutMs = 25;
  const lookup = spyOn(apiKeys, "findApiKeyByToken").mockResolvedValue({ id: token, label: "fixture", role: "user", sessions: [session] });
  const status = spyOn(connectionManager, "getSessionStatus").mockReturnValue({ exists: true, connected: true, user: null, qrCode: null });
  let delivered = 0;
  const conn = spyOn(connectionManager, "getSession").mockReturnValue({
    isOnWhatsApp: () => preflight.promise,
    sendMessage: async () => { delivered++; return { key: { id: "sent" } }; },
  } as unknown as ReturnType<typeof connectionManager.getSession>);
  const send = () => messageRoutes.request("/", jsonRequest({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, { receiver: "628123450033", messages: "fixture" }));
  try {
    expect((await send()).status).toBe(504);
    preflight.resolve(true);
    await new Promise<void>((done) => setImmediate(done));
    expect(delivered).toBe(0);
    expect((await send()).status).toBe(200);
    expect(delivered).toBe(1);
  } finally {
    preflight.resolve(false);
    config.send.timeoutMs = timeout;
    conn.mockRestore();
    status.mockRestore();
    lookup.mockRestore();
  }
});

test("unified send ignores from and sends only from the authenticated key's one session", async () => {
  const sessionId = `bound-${randomUUID()}`;
  const token = `fixture-${randomUUID()}`;
  const configEnv = config.env;
  const originalGlobalToken = config.auth.globalToken;
  config.env = "production";
  config.auth.globalToken = "legacy-global-token";
  const lookup = spyOn(apiKeys, "findApiKeyByToken").mockImplementation(async (value) =>
    value === token
      ? { id: token, label: "fixture", role: "user", sessions: [sessionId] }
      : value === "global-fixture"
        ? { id: "global-fixture", label: "fixture", role: "user", sessions: ["*"] }
        : null,
  );
  const status = spyOn(connectionManager, "getSessionStatus").mockImplementation((id) => ({
    exists: id === sessionId,
    connected: id === sessionId,
    user: null,
    qrCode: null,
  }));
  // SAFETY: The route only calls isOnWhatsApp and sendMessage on this connection double.
  const conn = spyOn(connectionManager, "getSession").mockReturnValue({
    isOnWhatsApp: async () => true,
    sendMessage: async () => ({ key: { id: "sent" } }),
  } as unknown as ReturnType<typeof connectionManager.getSession>);
  const send = (from?: unknown, credential = token) =>
    messageRoutes.request(
      "/",
      jsonRequest(
        { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
        { receiver: "628123450033", messages: "fixture", ...(from === undefined ? {} : { from }) },
      ),
    );
  try {
    for (const from of [undefined, "another-session", { arbitrary: true }]) {
      expect((await send(from)).status).toBe(200);
      expect(conn).toHaveBeenLastCalledWith(sessionId);
    }
    for (const from of [undefined, sessionId]) {
      const global = await send(from, "global-fixture");
      expect(global.status).toBe(403);
      expect((await global.json()).code).toBe("SESSION_KEY_REQUIRED");
    }
    expect((await send(sessionId, "legacy-global-token")).status).toBe(403);
    expect((await send(sessionId, "invalid-fixture")).status).toBe(401);
    config.env = "development";
    expect((await send()).status).toBe(200);
    status.mockReturnValueOnce({ exists: true, connected: false, user: null, qrCode: null });
    const offline = await send("another-session");
    expect(offline.status).toBe(409);
    expect((await offline.json()).code).toBe("SESSION_NOT_CONNECTED");
    expect(conn).toHaveBeenCalledTimes(4);
    const contract = await (await messageRoutes.request("/schema")).json();
    expect(contract.properties.from).toBeUndefined();
  } finally {
    config.env = configEnv;
    config.auth.globalToken = originalGlobalToken;
    lookup.mockRestore();
    status.mockRestore();
    conn.mockRestore();
  }
});

test("session health accepts the REST key, reports offline, and hides out-of-scope sessions", async () => {
  const id = "health-fixture";
  const key = "health-fixture-key";
  const previousEnv = config.env;
  config.env = "development";
  const lookup = spyOn(apiKeys, "findApiKeyByToken").mockImplementation(async (value) =>
    value === key ? { id: key, label: "fixture", role: "user", sessions: [id] } : null,
  );
  const status = spyOn(connectionManager, "getSessionStatus").mockReturnValue({
    exists: true,
    connected: true,
    user: { id: "private" },
    qrCode: "private",
  });
  const saved = spyOn(authState, "listKnownSessions").mockResolvedValue([
    { id, paired: true, metadata: { sessionName: "Private" } },
  ]);
  const nextRetry = spyOn(connectionManager, "nextRetryAt").mockReturnValue(null);
  const request = (session = id, token = key) =>
    sessionRoutes.request(`/${session}/status`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  try {
    expect((await request(id, "")).status).toBe(401);
    const unauthorized = await request("existing-unrelated");
    const unknown = await request("unknown-unrelated");
    expect(unauthorized.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await unauthorized.json()).toEqual(await unknown.json());
    expect(status).not.toHaveBeenCalled();
    expect(saved).not.toHaveBeenCalled();

    const online = await request();
    expect(online.status).toBe(200);
    expect(online.headers.get("Cache-Control")).toBe("no-store");
    expect((await online.json()).data).toEqual({ connected: true, state: "connected", reason: null, nextRetryAt: null, pairingMethod: null });
    const retryAt = Date.now() + 30 * 60_000;
    status.mockReturnValue({ exists: true, connected: false, user: null, qrCode: null });
    nextRetry.mockReturnValueOnce(retryAt);
    const retrying = await request();
    expect(retrying.status).toBe(503);
    expect((await retrying.json()).data).toEqual({ connected: false, state: "retry_scheduled", reason: null, nextRetryAt: retryAt, pairingMethod: null });
    expect(saved).not.toHaveBeenCalled();

    status.mockReturnValue({ exists: false, connected: false, user: null, qrCode: null });
    const offline = await request();
    expect(offline.status).toBe(503);
    expect((await offline.json()).data).toEqual({ connected: false, state: "disconnected", reason: null, nextRetryAt: null, pairingMethod: null });
    saved.mockResolvedValue([]);
    const missing = await request();
    expect(missing.status).toBe(404);
    expect((await missing.json()).data).toBeNull();
  } finally {
    config.env = previousEnv;
    lookup.mockRestore();
    status.mockRestore();
    nextRetry.mockRestore();
    saved.mockRestore();
  }
});

test("legacy body sends require scope before looking up a session", async () => {
  const previousEnv = config.env;
  const previousGlobal = config.auth.globalToken;
  config.env = "production";
  config.auth.globalToken = "";
  const sessionId = "legacy-scope-fixture";
  const auth = spyOn(apiKeys, "findApiKeyByToken").mockResolvedValue({
    id: "legacy-scope-key",
    label: "fixture",
    role: "user",
    sessions: [sessionId],
  });
  const exists = spyOn(connectionManager, "hasSession").mockReturnValue(true);
  const send = spyOn({ send: async () => ({ key: { id: "fixture" } }) }, "send");
  const conn = spyOn(connectionManager, "getSession").mockReturnValue({
    sendMessage: send,
  } as unknown as ReturnType<typeof connectionManager.getSession>);
  const request = (id: string, headers = { Authorization: "Bearer fixture" }, message: unknown = { text: "Hello" }) =>
    chatRoutes.request(
      "/send",
      jsonRequest(headers, { sessionId: id, receiver: "12345@lid", message }),
    );
  try {
    expect((await request(sessionId, { Authorization: "" })).status).toBe(401);
    expect((await request("not a session id")).status).toBe(400);
    expect((await request("other-session")).status).toBe(403);
    expect((await request(sessionId, undefined, { document: { url: "fixture.txt" } })).status).toBe(400);
    expect(exists).not.toHaveBeenCalled();
    expect(conn).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect((await request(sessionId)).status).toBe(200);
    expect(conn).toHaveBeenCalledWith(sessionId);
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    config.env = previousEnv;
    config.auth.globalToken = previousGlobal;
    auth.mockRestore();
    exists.mockRestore();
    conn.mockRestore();
    send.mockRestore();
  }
});

test("agent destinations require both admin permission and an operator-approved URL", async () => {
  const id = "agent-session-fixture";
  const owner = spyOn(sessionOwners, "getSessionOwner").mockReturnValue("fixture-manager");
  const lookup = spyOn(connectionManager, "getSession");
  const previous = config.ai.agentUrl;
  const approved = "https://agent.example.invalid/approved";
  config.ai.agentUrl = approved;
  const request = async (role: "admin" | "manager", agentUrl: string) =>
    dashboardApi.request(`/sessions/${id}/ai-config`, {
      method: "PATCH",
      headers: await dashboardHeaders(role),
      body: JSON.stringify({ ai: { agentUrl } }),
    });
  try {
    expect((await request("manager", approved)).status).toBe(403);
    expect((await request("admin", "https://agent.example.invalid/other")).status).toBe(400);
    expect(lookup).not.toHaveBeenCalled();
  } finally {
    config.ai.agentUrl = previous;
    owner.mockRestore();
    lookup.mockRestore();
  }
});

test("event snapshots and streams enforce session and capability boundaries", async () => {
  const owned = "event-owned-session";
  const other = "event-other-session";
  const owner = spyOn(sessionOwners, "getSessionOwner").mockImplementation((id) =>
    id === owned ? "fixture-manager" : "",
  );
  const manager = await dashboardHeaders("manager");
  const admin = await dashboardHeaders("admin");
  const assistant = await dashboardHeaders("assistant");
  const emit = (sessionId: string, event: string, data: unknown) =>
    eventBus.emit("baileys-event", { sessionId, event, data, timestamp: 0 });
  try {
    eventBus.clearEvents();
    emit(owned, "messages.upsert", { marker: "own" });
    emit(other, "messages.upsert", { marker: "other" });
    const recent = (headers: HeadersInit) =>
      dashboardApi.request("/events/recent?limit=1", { headers });
    expect((await recent(assistant)).status).toBe(403);
    expect(
      (await (await recent(manager)).json()).data.map(
        (entry: { sessionId: string }) => entry.sessionId,
      ),
    ).toEqual([owned]);
    expect(
      (await (await recent(admin)).json()).data.map(
        (entry: { sessionId: string }) => entry.sessionId,
      ),
    ).toEqual([other]);
    expect((await dashboardApi.request("/events/stream", { headers: assistant })).status).toBe(403);
    expect(
      (await dashboardApi.request(`/sessions/${other}/chat-events`, { headers: manager })).status,
    ).toBe(403);
    owner.mockImplementation((id) => (id === owned ? "fixture-assistant" : ""));
    const stream = await dashboardApi.request(`/sessions/${owned}/chat-events`, {
      headers: assistant,
    });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    const reads = spyOn(dashboardUserStore, "read");
    const readsBefore = reads.mock.calls.length;
    try {
      emit(owned, "messages.upsert", { marker: "not-for-chat-stream" });
      emit(other, "presence.update", { marker: "other-session" });
      emit(owned, "presence.update", { marker: "visible-presence" });
      const first = new TextDecoder().decode((await reader.read()).value);
      expect(first).toContain("visible-presence");
      expect(first).not.toContain("not-for-chat-stream");
      expect(first).not.toContain("other-session");
      expect(reads.mock.calls.length).toBe(readsBefore);
    } finally {
      await reader.cancel();
    }
  } finally {
    eventBus.clearEvents();
    owner.mockRestore();
  }
});

test("event streams cap each account and reclaim a stream that stops reading", async () => {
  const headers = await dashboardHeaders("admin");
  const secondLogin = await dashboardHeaders("admin");
  const open = (tokenHeaders = headers) => dashboardApi.request("/events/stream", { headers: tokenHeaders });
  const streams: Response[] = [];
  const listeners = eventBus.listenerCount("baileys-event");
  try {
    for (let i = 0; i < 8; i++) {
      const stream = await open();
      streams.push(stream);
      expect(stream.status).toBe(200);
    }
    const extra = await open(secondLogin);
    if (extra.ok) streams.push(extra);
    expect(extra.status).toBe(429);
    for (let i = 0; i < 40; i++) eventBus.emit("baileys-event", { sessionId: "fixture", event: "presence.update", data: i });
    await new Promise<void>((done) => setImmediate(done));
    expect(eventBus.listenerCount("baileys-event")).toBe(listeners);
    const recovered = await open();
    streams.push(recovered);
    expect(recovered.status).toBe(200);
  } finally {
    await Promise.all(streams.map((stream) => stream.body?.cancel()));
    eventBus.clearEvents();
  }
});

test("dashboard Messaging validates the JSON payload before looking up a transport", async () => {
  const headers = await dashboardHeaders("admin");
  const delivered = spyOn({ send: async (_jid: string, _message: unknown) => ({ key: { id: "sent" } }) }, "send");
  const transport = spyOn(connectionManager, "getSession").mockReturnValue({ sendMessage: delivered } as unknown as ReturnType<typeof connectionManager.getSession>);
  const send = (body: unknown) => dashboardApi.request("/sessions/dashboard-message-fixture/send", jsonRequest(headers, body));
  try {
    expect((await send(null)).status).toBe(400);
    expect((await send({ receiver: "628123450033", message: { image: { url: "not-an-http-url" } } })).status).toBe(400);
    expect(transport).not.toHaveBeenCalled();
    expect((await send({ receiver: "628123450033", message: { text: "Fixture" } })).status).toBe(200);
    expect(delivered).toHaveBeenCalledWith("628123450033@s.whatsapp.net", { text: "Fixture" });
  } finally {
    transport.mockRestore();
  }
});

test("single-send REST routes keep LIDs intact and only verify actual phone numbers", async () => {
  const id = "lid-send-fixture";
  const lid = "123456789123456@lid";
  const phone = "628111123456";
  const previousEnv = config.env;
  config.env = "development";
  const lookup = spyOn(apiKeys, "findApiKeyByToken").mockResolvedValue({
    id: "lid-fixture",
    label: "fixture",
    role: "user",
    sessions: [id],
  });
  const status = spyOn(connectionManager, "getSessionStatus").mockReturnValue({
    exists: true,
    connected: true,
    user: null,
    qrCode: null,
  });
  const has = spyOn(connectionManager, "hasSession").mockImplementation((value) => value === id);
  const registered = spyOn({ check: async (_jid: string) => true }, "check");
  const send = spyOn({ send: async (_jid: string) => ({ key: { id: "sent" } }) }, "send");
  const get = spyOn(connectionManager, "getSession").mockReturnValue({
    isOnWhatsApp: registered,
    sendMessage: send,
  } as unknown as ReturnType<typeof connectionManager.getSession>);
  const headers = { Authorization: "Bearer fixture", "Content-Type": "application/json" };
  const routes = [
    (receiver: string, isGroup = false) =>
      messageRoutes.request("/", jsonRequest(headers, { receiver, isGroup, messages: "Hello" })),
    (receiver: string, isGroup = false) =>
      chatRoutes.request(
        `/${id}/send`,
        jsonRequest(headers, { receiver, isGroup, message: { text: "Hello" } }),
      ),
    (receiver: string, isGroup = false) =>
      chatRoutes.request(
        "/send",
        jsonRequest(headers, { sessionId: id, receiver, isGroup, message: { text: "Hello" } }),
      ),
  ];
  try {
    for (const request of routes) {
      expect((await request(lid)).status).toBe(200);
      expect(send.mock.calls.at(-1)?.[0]).toBe(lid);
      expect((await request(phone)).status).toBe(200);
      expect(send.mock.calls.at(-1)?.[0]).toBe(`${phone}@s.whatsapp.net`);
      expect((await request("123wrong@lid")).status).toBe(400);
      expect((await request(lid, true)).status).toBe(400);
    }
    expect(registered.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [`${phone}@s.whatsapp.net`]),
    );
    expect(send).toHaveBeenCalledTimes(6);
  } finally {
    config.env = previousEnv;
    lookup.mockRestore();
    status.mockRestore();
    has.mockRestore();
    registered.mockRestore();
    send.mockRestore();
    get.mockRestore();
  }
});
