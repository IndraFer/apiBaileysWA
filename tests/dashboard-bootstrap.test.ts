import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import config from "@/config";
import dashboardApi from "@/dashboard/api";
import dashboardAuth from "@/dashboard/auth";
import eventBus from "@/dashboard/eventBus";
import { createDashboardUserStore, dashboardUserStore } from "@/dashboard/userStore";

const setupToken = "fixture-setup-token-at-least-32-characters";
const password = "A strong test password only";

const peer = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });

function register(username: string, bootstrapToken?: string, ip = "192.0.2.100") {
  return dashboardAuth.request(
    "/register",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, bootstrapToken }),
    },
    peer(ip),
  );
}

async function withStore(run: (file: string) => Promise<void>) {
  // Isolate fixture writes from the operator's dashboard users.
  mkdirSync("data", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), "data", "bootstrap-test-"));
  const file = join(dir, "users.json");
  const store = createDashboardUserStore(file);
  const read = spyOn(dashboardUserStore, "read").mockImplementation(store.read);
  const save = spyOn(dashboardUserStore, "write").mockImplementation(store.write);
  const previous = { ...config.dashboard };
  config.dashboard.bootstrapToken = setupToken;
  config.dashboard.jwtMisconfigured = false;
  config.dashboard.registrationEnabled = false;
  try {
    await run(file);
  } finally {
    Object.assign(config.dashboard, previous);
    read.mockRestore();
    save.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("dashboard creates exactly one protected first admin and blocks token reuse", async () => {
  await withStore(async (file) => {
    config.dashboard.bootstrapToken = "";
    const inactive = await dashboardAuth.request("/status");
    expect((await inactive.json()).data.bootstrapEnabled).toBe(false);
    expect((await register("admin_one", setupToken)).status).toBe(403);
    config.dashboard.bootstrapToken = setupToken;
    expect((await register("admin_one", "incorrect-setup-token")).status).toBe(403);
    const results = await Promise.all([
      register("admin_one", setupToken),
      register("admin_two", setupToken),
    ]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    const users = createDashboardUserStore(file).read();
    expect(users.map((user) => user.role)).toEqual(["admin"]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).not.toContain(setupToken);
    const login = await dashboardAuth.request(
      "/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: users[0].username, password }),
      },
      peer("192.0.2.101"),
    );
    expect(login.status).toBe(200);
    expect((await register("admin_three", setupToken)).status).toBe(403);
  });
});

test("current role, token purpose, and persistent revocation apply to HTTP and SSE", async () => {
  await withStore(async () => {
    const api = new Hono();
    api.route("/dashboard/api/auth", dashboardAuth);
    api.route("/dashboard/api", dashboardApi);
    const request = (path: string, token: string, method = "GET", body?: unknown) =>
      api.request(
        `/dashboard/api${path}`,
        {
          method,
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
        peer("192.0.2.104"),
      );
    const created = await register("admin_owner", setupToken, "192.0.2.103");
    const admin = (await created.json()).data.token;
    const added = await request("/auth/users", admin, "POST", {
      username: "second_admin",
      password,
      role: "admin",
    });
    expect(added.status).toBe(201);
    const id = (await added.json()).data.id;
    const login = await request("/auth/login", "", "POST", { username: "second_admin", password });
    const delegate = (await login.json()).data.token;
    const issued = await request("/auth/stream-token", delegate);
    const streamToken = (await issued.json()).data.token;
    expect((await request("/auth/me", streamToken)).status).toBe(401);
    expect(
      (
        await api.request("/dashboard/api/auth/me", {
          headers: { Cookie: `wa_dashboard_session=${streamToken}` },
        })
      ).status,
    ).toBe(401);
    expect((await api.request(`/dashboard/api/events/stream?token=${admin}`)).status).toBe(401);
    const stream = await api.request(`/dashboard/api/events/stream?token=${streamToken}`);
    expect(stream.status).toBe(200);
    const reader = stream.body?.getReader();
    if (!reader) throw new Error("Expected SSE body");
    const emit = () =>
      eventBus.emit("baileys-event", {
        sessionId: "fixture",
        event: "presence.update",
        data: {},
        timestamp: 0,
      });
    try {
      emit();
      expect((await reader.read()).done).toBe(false);
      expect(
        (await request(`/auth/users/${id}/role`, admin, "PUT", { role: "assistant" })).status,
      ).toBe(200);
      expect((await request("/auth/users", delegate)).status).toBe(403);
      expect((await (await request("/auth/me", delegate)).json()).data.role).toBe("assistant");
      // Permission loss closes an idle stream without requiring another event.
      expect((await reader.read()).done).toBe(true);
    } finally {
      await reader.cancel();
      eventBus.clearEvents();
    }
    expect((await request("/auth/logout", delegate, "POST")).status).toBe(200);
    expect((await request("/auth/me", delegate)).status).toBe(401);
    expect((await api.request(`/dashboard/api/events/stream?token=${streamToken}`)).status).toBe(
      401,
    );
    const secondLogin = await request("/auth/login", "", "POST", {
      username: "admin_owner",
      password,
    });
    const anotherDevice = (await secondLogin.json()).data.token;
    expect(
      (
        await request("/auth/password", anotherDevice, "PUT", {
          currentPassword: password,
          newPassword: "New fixture password for changed account",
        })
      ).status,
    ).toBe(200);
    expect((await request("/auth/me", admin)).status).toBe(401);
    expect((await request("/auth/me", anotherDevice)).status).toBe(401);
  });
});

test("a damaged dashboard user store cannot be treated as fresh setup", async () => {
  await withStore(async (file) => {
    for (const broken of ["{", "[]"]) {
      writeFileSync(file, broken);
      expect((await dashboardAuth.request("/status")).status).toBe(503);
      expect((await register("admin_one", setupToken, "192.0.2.102")).status).toBe(503);
      expect(readFileSync(file, "utf8")).toBe(broken);
    }
  });
});
