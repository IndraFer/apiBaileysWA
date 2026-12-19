import { expect, spyOn, test } from "bun:test";
import * as authState from "@/baileys/authState";
import connectionManager from "@/baileys/connectionManager";
import config from "@/config";
import dashboardApi from "@/dashboard/api";
import * as sessionOwners from "@/dashboard/sessionOwners";
import messageRoutes from "@/routes/messages";
import sessionRoutes from "@/routes/session";
import * as apiKeys from "@/services/apiKeys";
import { dashboardIdentityFixture } from "./support/dashboardIdentity";

const selected = "global-fixture-sales";
const other = "global-fixture-other";
const offline = "global-fixture-offline";
const auditLabel = "Private integration fixture";
const auditKeyId = "global-key-fixture";
const body = { receiver: "628123450033", messages: "Fixture" };
const transport = { send: async () => ({ key: { id: "fixture-sent" } }) };
const globalKey = { id: auditKeyId, label: auditLabel, role: "user" as const, sessions: ["*"], scope: "global-send" as const };

const jsonPost = (headers: Record<string, string>, payload: unknown) => ({
  method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(payload),
});
const liveEntry = (sessionId: string, sessionName: string) => ({ sessionId, sessionName });

const fixturePeer = { incoming: { socket: { remoteAddress: "192.0.2.41" } } };
const send = (selector: Record<string, unknown>, token = "global-fixture", idempotency?: string) =>
  messageRoutes.request("/", jsonPost({ Authorization: `Bearer ${token}`, ...(idempotency ? { "Idempotency-Key": idempotency } : {}) }, { ...body, ...selector }), fixturePeer);

function transportFixture() {
  const deliver = spyOn(transport, "send");
  const get = spyOn(connectionManager, "getSession").mockReturnValue({
    isOnWhatsApp: async () => true, sendMessage: deliver,
  } as unknown as ReturnType<typeof connectionManager.getSession>);
  const status = spyOn(connectionManager, "getSessionStatus").mockImplementation((id) => ({
    exists: [selected, other].includes(id), connected: [selected, other].includes(id), user: null, qrCode: null,
  }));
  const hasSession = spyOn(connectionManager, "hasSession").mockImplementation((id) => [selected, other].includes(id));
  const lookup = spyOn(apiKeys, "findApiKeyByToken").mockImplementation(async (token) => {
    if (token === "global-fixture") return globalKey;
    if (token === "legacy-fixture") return { ...globalKey, scope: undefined, role: "admin" };
    if (token === "session-fixture") return { id: "session-fixture", label: "Session", sessions: [selected], role: "user" };
    return null;
  });
  return { deliver, get, restore() { deliver.mockRestore(); get.mockRestore(); status.mockRestore(); lookup.mockRestore(); hasSession.mockRestore(); } };
}

test("global send resolves exact names and IDs, with no default or online tie-break", async () => {
  const fixture = transportFixture();
  const live = spyOn(connectionManager, "listSessionIdentities").mockReturnValue([liveEntry(selected, "Sales")]);
  const saved = spyOn(authState, "listKnownSessions").mockResolvedValue([
    { id: offline, metadata: { sessionName: "Sales" }, paired: true },
  ]);
  try {
    for (const [selector, status, code] of [
      [{}, 400, "INVALID_SESSION_SELECTOR"],
      [{ sessionId: "" }, 400, "INVALID_SESSION_SELECTOR"],
      [{ sessionName: "   " }, 400, "INVALID_SESSION_SELECTOR"],
      [{ sessionId: selected, sessionName: "Sales" }, 400, "INVALID_SESSION_SELECTOR"],
      [{ sessionName: "sales" }, 404, "SESSION_NOT_FOUND"],
      [{ sessionName: "Sales " }, 404, "SESSION_NOT_FOUND"],
      [{ sessionId: "unknown-fixture" }, 404, "SESSION_NOT_FOUND"],
      [{ sessionName: "Sales" }, 409, "AMBIGUOUS_SESSION_NAME"],
      [{ sessionId: offline }, 409, "SESSION_NOT_CONNECTED"],
    ] as const) {
      const response = await send(selector);
      expect(response.status).toBe(status);
      expect((await response.json()).code).toBe(code);
    }
    saved.mockRejectedValueOnce(new Error("Fixture catalog unavailable"));
    const unavailable = await send({ sessionName: "Sales" });
    expect(unavailable.status).toBe(503);
    expect((await unavailable.json()).code).toBe("SESSION_CATALOG_UNAVAILABLE");
    expect(fixture.deliver).not.toHaveBeenCalled();
    expect((await send({ sessionId: selected })).status).toBe(200);
    expect(fixture.get).toHaveBeenLastCalledWith(selected);
    saved.mockResolvedValue([]);
    expect((await send({ sessionName: "Sales" }, "global-fixture", "name-rebound-fixture")).status).toBe(200);
    live.mockReturnValue([liveEntry(other, "Sales")]);
    const rebound = await send({ sessionName: "Sales" }, "global-fixture", "name-rebound-fixture");
    expect(rebound.status).toBe(409);
    expect((await rebound.json()).code).toBe("IDEMPOTENCY_CONFLICT");
    expect((await send({ sessionId: other }, "legacy-fixture")).status).toBe(403);
    expect((await send({ sessionId: other, sessionName: 42 }, "session-fixture")).status).toBe(200);
    expect(fixture.get).toHaveBeenLastCalledWith(selected);
    expect(fixture.deliver).toHaveBeenCalledTimes(3);
  } finally {
    fixture.restore(); live.mockRestore(); saved.mockRestore();
  }
});

test("global key management is admin-only and manager audit rows expose activity, not credentials", async () => {
  const fixture = transportFixture();
  const identity = dashboardIdentityFixture();
  identity.start();
  const owner = spyOn(sessionOwners, "getSessionOwner").mockImplementation((id) => id === selected ? "global-manager" : "");
  const globalSummary = { ...globalKey, createdAt: "2026-01-01T00:00:00Z", lastUsedAt: null };
  const list = spyOn(apiKeys, "listApiKeys").mockResolvedValue([globalSummary]);
  const create = spyOn(apiKeys, "createApiKey").mockResolvedValue({ key: globalSummary, token: "wa_test_fixture" });
  const revoke = spyOn(apiKeys, "revokeApiKey").mockResolvedValue(true);
  const prev = { ...config.auditLog };
  const prevEnv = config.env;
  config.auditLog.enabled = true;
  config.auditLog.body = true;
  config.env = "production";
  try {
    const admin = { Authorization: `Bearer ${await identity.sign("global-admin", "admin", "admin")}` };
    const manager = { Authorization: `Bearer ${await identity.sign("global-manager", "manager", "manager")}` };
    const assistant = { Authorization: `Bearer ${await identity.sign("global-assistant", "assistant", "assistant")}` };
    const keys = "/api-keys";
    const createGlobal = (headers: Record<string, string>) => dashboardApi.request(keys, jsonPost(headers, { label: auditLabel, scope: "global-send" }));
    expect((await createGlobal(manager)).status).toBe(403);
    expect((await createGlobal(assistant)).status).toBe(403);
    expect(create).not.toHaveBeenCalled();
    const issued = await createGlobal(admin);
    expect(issued.status).toBe(201);
    expect((await issued.json()).data.token).toBe("wa_test_fixture");
    expect((await (await dashboardApi.request(keys, { headers: manager })).json()).data).toEqual([]);
    expect((await (await dashboardApi.request(keys, { headers: admin })).json()).data).toEqual([globalSummary]);
    expect((await dashboardApi.request(`${keys}/${auditKeyId}`, { method: "DELETE", headers: manager })).status).toBe(404);
    expect(revoke).not.toHaveBeenCalled();
    expect((await sessionRoutes.request(`/${selected}/status`, { headers: { Authorization: "Bearer global-fixture" } })).status).toBe(403);
    expect((await send({ sessionId: selected })).status).toBe(200);
    expect((await send({ sessionId: other })).status).toBe(200);
    expect((await send({})).status).toBe(400);
    const adminRows = (await (await dashboardApi.request("/api-logs?limit=3", { headers: admin })).json()).data;
    expect(adminRows).toHaveLength(3);
    expect(adminRows[0]).toMatchObject({ keyId: auditKeyId, keyLabel: auditLabel, session: null });
    expect((await dashboardApi.request(`${keys}/${auditKeyId}`, { method: "DELETE", headers: admin })).status).toBe(200);
    list.mockResolvedValue([]);
    const managerRows = (await (await dashboardApi.request("/api-logs?limit=1", { headers: manager })).json()).data;
    expect(managerRows).toEqual([{
      timestamp: adminRows[2].timestamp, keyLabel: "Global API", session: selected,
      receiver: adminRows[2].receiver, type: "text", status: 200, latencyMs: adminRows[2].latencyMs,
    }]);
    expect((await (await dashboardApi.request(`/api-logs?keyId=${auditKeyId}`, { headers: manager })).json()).data).toEqual([]);
    expect((await dashboardApi.request("/api-logs", { headers: assistant })).status).toBe(403);
    const overview = await dashboardApi.request("/overview", { headers: manager });
    expect(overview.status).toBe(200);
    expect(JSON.stringify((await overview.json()).data.daily)).not.toContain("apiRequests");
  } finally {
    identity.stop(); fixture.restore(); owner.mockRestore();
    list.mockRestore(); create.mockRestore(); revoke.mockRestore();
    Object.assign(config.auditLog, prev); config.env = prevEnv;
  }
});
