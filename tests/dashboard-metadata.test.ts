import { expect, test } from "bun:test";
import { Hono } from "hono";
import config from "@/config";
import { loadDashboard } from "@/dashboard/loader";

test("dashboard serves crawler-readable metadata and correctly sized icons from the configured origin", async () => {
  const previous = { ...config.dashboard };
  config.dashboard.enabled = true;
  config.dashboard.publicOrigin = "https://gateway.example.invalid";
  const app = new Hono();
  loadDashboard(app);
  const url = "https://gateway.example.invalid/dashboard/";
  const art = `${url}open-graph.png`;
  try {
    for (const path of ["/dashboard/", "/dashboard/index.html"]) {
      const response = await app.request(path, {
        headers: { Host: "untrusted-host.invalid", "X-Forwarded-Host": "untrusted-proxy.invalid" },
      });
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain("<title>WhatsApp API Gateway</title>");
      expect(html).toContain(`rel="canonical" href="${url}"`);
      expect(html).toContain(`property="og:image" content="${art}"`);
      expect(html).toContain(`property="og:image:secure_url" content="${art}"`);
      expect(html).toContain(`name="twitter:image" content="${art}"`);
      expect(html).toContain(
        'rel="apple-touch-icon" sizes="180x180" href="/dashboard/apple-touch-icon.png"',
      );
      expect(html).not.toContain("untrusted-host.invalid");
      expect(html).not.toContain("untrusted-proxy.invalid");
      expect(html).not.toContain("DASHBOARD_SOCIAL_URLS");
    }
    for (const [asset, width, height] of [
      ["open-graph.png", 1200, 630],
      ["apple-touch-icon.png", 180, 180],
    ] as const) {
      const response = await app.request(`/dashboard/${asset}`);
      expect(response.headers.get("Content-Type")).toContain("image/png");
      const png = Buffer.from(await response.arrayBuffer());
      expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([width, height]);
    }
    for (const origin of ["", "https://gateway.example.invalid/elsewhere", "https://gateway!.example.invalid", "javascript:ignored"]) {
      config.dashboard.publicOrigin = origin;
      const html = await (await app.request("/dashboard/")).text();
      expect(html).not.toContain('property="og:image"');
      expect(html).not.toContain('rel="canonical"');
      expect(html).toContain('property="og:title" content="WhatsApp API Gateway"');
    }
  } finally {
    Object.assign(config.dashboard, previous);
  }
});
