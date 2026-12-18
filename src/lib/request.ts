/**
 * Request helpers shared by the HTTP layer.
 */
import type { Context, HonoRequest } from "hono";
import config from "@/config";

/** Decode an object-shaped JSON body without trusting the shape of its fields. */
export async function readJsonObject(req: HonoRequest): Promise<Record<string, unknown> | null> {
  const value: unknown = await req.json().catch(() => null);
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * True when the request reached us over HTTPS, either directly or through a
 * trusted reverse proxy (TRUST_PROXY=true). Used to decide the cookie Secure
 * flag, HSTS and the production HTTPS redirect.
 */
export function isSecureRequest(c: Context): boolean {
  if (config.trustProxy) {
    const proto = c.req.header("x-forwarded-proto")?.split(",").at(-1)?.trim();
    if (proto === "http" || proto === "https") return proto === "https";
  }
  return new URL(c.req.url).protocol === "https:";
}

/** Normalize a configured HTTP(S) origin without accepting paths or HTML metacharacters. */
export function parseHttpOrigin(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (!/^https?:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::\d+)?$/i.test(url.origin) || url.username ||
        url.password || url.pathname !== "/" || url.search || url.hash) return;
    return url.origin;
  } catch {
    return;
  }
}

export function requestOrigin(c: Context): string {
  const { host } = new URL(c.req.url);
  return `${isSecureRequest(c) ? "https" : "http"}://${host}`;
}

export function dashboardOrigin(c: Context): string {
  return parseHttpOrigin(config.dashboard.publicOrigin) ?? requestOrigin(c);
}
