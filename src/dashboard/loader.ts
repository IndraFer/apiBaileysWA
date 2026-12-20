/**
 * Modular Dashboard Loader
 *
 * Checks if dashboard UI files exist. If present, mounts:
 * - Static file serving for dashboard-ui/
 * - Dashboard auth routes
 * - Dashboard API routes
 *
 * If absent or disabled, logs an info message. Never throws.
 */
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import type { Hono } from "hono";
import config from "@/config";
import dashboardApi from "@/dashboard/api";
import dashboardAuth from "@/dashboard/auth";
import logger from "@/lib/logger";
import { parseHttpOrigin } from "@/lib/request";
import { fileExists, serveFile } from "@/lib/runtime";

const DASHBOARD_UI_DIR = join(process.cwd(), "src", "dashboard-ui");
const VENDOR_ROOT = join(process.cwd(), "node_modules");
const VENDOR_FILES = new Map([
  ["purify.min.js", "dompurify/dist/purify.min.js"],
  ["chart.umd.js", "chart.js/dist/chart.umd.js"],
]);

/** Version shown in the login footer; a placeholder keeps the markup static. */
const APP_VERSION_PLACEHOLDER = "__APP_VERSION__";
const SOCIAL_URLS_PLACEHOLDER = "<!-- DASHBOARD_SOCIAL_URLS -->";
let cachedVersion = "v1.0.0";
try {
  const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf-8")) as {
    version?: string;
  };
  cachedVersion = `v${pkg.version || "1.0.0"}`;
} catch {
  /* keep the fallback */
}

/** Only the operator can choose absolute link-preview URLs, never request headers. */
function socialUrls(): string {
  const origin = parseHttpOrigin(config.dashboard.publicOrigin);
  if (!origin) return "";
  const dashboard = `${origin}/dashboard/`;
  const image = `${dashboard}open-graph.png?v=3`;
  const alt = "Self-hosted Messaging API Gateway. Unofficial integration for WhatsApp. Portable lightweight AI routing and a visual dashboard.";
  return [
    `<link rel="canonical" href="${dashboard}" />`,
    `<meta property="og:url" content="${dashboard}" />`,
    `<meta property="og:image" content="${image}" />`,
    ...(origin.startsWith("https:") ? [`<meta property="og:image:secure_url" content="${image}" />`] : []),
    '<meta property="og:image:type" content="image/png" />',
    '<meta property="og:image:width" content="1200" />',
    '<meta property="og:image:height" content="630" />',
    `<meta property="og:image:alt" content="${alt}" />`,
    `<meta name="twitter:image" content="${image}" />`,
    `<meta name="twitter:image:alt" content="${alt}" />`,
  ].join("\n\t\t");
}

/** Render metadata on the server so preview crawlers and CSP need no script. */
async function serveIndex(htmlPath: string): Promise<Response> {
  const html = await readFile(htmlPath, "utf-8");
  return new Response(html.replaceAll(APP_VERSION_PLACEHOLDER, cachedVersion).replace(SOCIAL_URLS_PLACEHOLDER, socialUrls), {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

export function loadDashboard(app: Hono): boolean {
  if (!config.dashboard.enabled) {
    logger.info("[Dashboard] Dashboard is disabled via DASHBOARD_ENABLED=false");
    return false;
  }

  if (!existsSync(DASHBOARD_UI_DIR)) {
    logger.info("[Dashboard] Dashboard UI directory not found at %s — skipping", DASHBOARD_UI_DIR);
    return false;
  }

  // Mount dashboard auth routes
  app.route("/dashboard/api/auth", dashboardAuth);

  // Mount dashboard API routes
  app.route("/dashboard/api", dashboardApi);

  app.get("/dashboard/vendor/:file", async (c) => {
    const file = VENDOR_FILES.get(c.req.param("file"));
    const physicalPath = file && join(VENDOR_ROOT, file);
    if (!physicalPath || !(await fileExists(physicalPath))) return c.notFound();
    return serveFile(physicalPath, MIME_TYPES[".js"]);
  });

  // Serve static files using runtime-agnostic helpers
  app.get("/dashboard/*", async (c) => {
    const rawPath = c.req.path;

    // Redirect /dashboard to /dashboard/ so relative URLs resolve correctly
    if (rawPath === "/dashboard" || rawPath === "/dashboard/") {
      if (rawPath === "/dashboard") {
        return c.redirect("/dashboard/");
      }
      const indexPath = join(DASHBOARD_UI_DIR, "index.html");
      if (await fileExists(indexPath)) {
        return serveIndex(indexPath);
      }
    }

    // Strip /dashboard/ prefix to get relative file path
    const filePath = rawPath.replace(/^\/dashboard\//, "");
    if (!filePath || filePath === "index.html") {
      const indexPath = join(DASHBOARD_UI_DIR, "index.html");
      return serveIndex(indexPath);
    }

    const fullPath = resolve(join(DASHBOARD_UI_DIR, filePath));

    // Prevent path traversal attacks
    if (!fullPath.startsWith(DASHBOARD_UI_DIR + sep)) {
      return c.json({ success: false, message: "Forbidden" }, 403);
    }

    if (await fileExists(fullPath)) {
      const ext = extname(fullPath);
      const contentType = MIME_TYPES[ext] || "application/octet-stream";
      return serveFile(fullPath, contentType);
    }

    // SPA fallback — return index.html for non-file routes (e.g. hash routes)
    const indexPath = join(DASHBOARD_UI_DIR, "index.html");
    if (await fileExists(indexPath)) {
      return serveIndex(indexPath);
    }

    return c.json({ success: false, message: "Not found" }, 404);
  });

  logger.info("📊 Dashboard at: http://%s:%d/dashboard", config.host, config.port);
  return true;
}

export default loadDashboard;
