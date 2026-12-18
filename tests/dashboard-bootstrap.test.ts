import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import config from "@/config";
import dashboardAuth from "@/dashboard/auth";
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
