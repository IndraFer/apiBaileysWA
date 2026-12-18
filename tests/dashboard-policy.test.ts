import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import app from "@/app";
import config from "@/config";
import { getClientIp } from "@/middleware/rateLimit";

test("dashboard ships SRI-verified assets from the same origin", async () => {
  const base = "https://gateway.example.invalid";
  const response = await app.request(`${base}/dashboard/`, {
    headers: { "x-forwarded-proto": "https" },
  });
  expect(response.status).toBe(200);
  const policy =
    response.headers.get("content-security-policy") ??
    response.headers.get("content-security-policy-report-only");
  expect(policy).toContain("script-src 'self'");
  expect(policy).toContain("object-src 'none'");
  const html = await response.text();
  const vendors = [
    ...html.matchAll(/src="(\/dashboard\/vendor\/[^"\s]+)"\s+integrity="sha384-([^"]+)"/g),
  ];
  expect(vendors.map(([, file]) => file)).toEqual([
    "/dashboard/vendor/purify.min.js",
    "/dashboard/vendor/chart.umd.js",
  ]);
  for (const [, file, digest] of vendors) {
    const asset = await app.request(`${base}${file}`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("javascript");
    expect(
      createHash("sha384")
        .update(Buffer.from(await asset.arrayBuffer()))
        .digest("base64"),
    ).toBe(digest);
  }
  expect((await app.request(`${base}/dashboard/vendor/unknown.js`)).status).toBe(404);
});

test("dashboard origin checks include scheme and port, with explicit proxy origin precedence", async () => {
  const previous = config.dashboard.publicOrigin;
  const headers = (origin: string) => ({ origin, "x-forwarded-proto": "https" });
  const base = "https://dashboard-origin-fixture.invalid:443";
  try {
    config.dashboard.publicOrigin = "";
    expect(
      (
        await app.request(`${base}/dashboard/`, {
          headers: headers("https://dashboard-origin-fixture.invalid"),
        })
      ).status,
    ).toBe(200);
    for (const origin of [
      "http://dashboard-origin-fixture.invalid",
      "https://dashboard-origin-fixture.invalid:8443",
      "null",
    ]) {
      expect((await app.request(`${base}/dashboard/`, { headers: headers(origin) })).status).toBe(
        403,
      );
    }
    config.dashboard.publicOrigin = "https://public-dashboard.invalid";
    expect(
      (
        await app.request(`${base}/dashboard/`, {
          headers: headers("https://public-dashboard.invalid"),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(`${base}/dashboard/`, {
          headers: headers("https://dashboard-origin-fixture.invalid"),
        })
      ).status,
    ).toBe(403);
  } finally {
    config.dashboard.publicOrigin = previous;
  }
});

test("only a valid IP from the trusted edge can replace the socket address", async () => {
  const fixture = new Hono();
  fixture.get("/", (c) => c.text(getClientIp(c)));
  const old = config.trustProxy;
  const read = async (value: string) =>
    (await fixture.request(
      "/",
      { headers: { "x-forwarded-for": value } },
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
    )).text();
  try {
    config.trustProxy = false;
    expect(await read("198.51.100.2")).toBe("127.0.0.1");
    config.trustProxy = true;
    expect(await read("198.51.100.2, 203.0.113.1")).toBe("203.0.113.1");
    expect(await read("invalid value")).toBe("127.0.0.1");
  } finally {
    config.trustProxy = old;
  }
});
