import { lookup } from "node:dns/promises";
import { type IncomingMessage, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { isPrivateAddress, validateOutboundUrl } from "@/lib/urlGuard";

const MAX_DNS_LOOKUPS = 32;
let lookups = 0;

export class OutboundTargetError extends Error {}
export class OutboundSizeError extends Error {}

type TargetPolicy = { blockInternal: boolean; internalOrigins?: readonly string[] };
type RequestOptions = TargetPolicy & {
  signal: AbortSignal;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
};

export function validateHttpTarget(raw: string, policy: TargetPolicy): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OutboundTargetError("Invalid outbound URL");
  }
  const invalid = validateOutboundUrl(raw, { blockInternal: blocksPrivate(url, policy) });
  if (invalid) throw new OutboundTargetError(invalid);
  if (url.username || url.password)
    throw new OutboundTargetError("URL credentials are not allowed");
  return url;
}

function blocksPrivate(url: URL, policy: TargetPolicy): boolean {
  return policy.blockInternal && !policy.internalOrigins?.includes(url.origin);
}

async function resolveHost(host: string, signal: AbortSignal): Promise<string[]> {
  signal.throwIfAborted();
  if (isIP(host)) return [host];
  if (lookups >= MAX_DNS_LOOKUPS) throw new Error("Outbound DNS is busy");
  lookups++;
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const query = lookup(host, { all: true }).finally(() => lookups--);
    const results = await Promise.race([query, aborted.promise]);
    return results.map((entry) => entry.address);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function resolveHttpTarget(raw: string, policy: TargetPolicy, signal: AbortSignal) {
  const url = validateHttpTarget(raw, policy);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await resolveHost(hostname, signal);
  if (!addresses.length || (blocksPrivate(url, policy) && addresses.some(isPrivateAddress))) {
    throw new OutboundTargetError("Outbound host resolves to a blocked address");
  }
  return { url, hostname, address: addresses[0] };
}

/** No redirects, no proxy re-resolution, no pooling between validated addresses. */
export async function requestPinned(
  raw: string,
  options: RequestOptions,
): Promise<IncomingMessage> {
  const { url, hostname, address } = await resolveHttpTarget(raw, options, options.signal);
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  const headers = new Headers(options.headers);
  for (const name of [
    "connection",
    "transfer-encoding",
    "upgrade",
    "proxy-authorization",
    "expect",
    "content-length",
  ]) {
    headers.delete(name);
  }
  headers.set("Host", url.host);
  headers.set("Accept-Encoding", "identity");
  if (options.body !== undefined)
    headers.set("Content-Length", String(Buffer.byteLength(options.body)));
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: address,
        port: url.port || undefined,
        ...(isIP(hostname) ? {} : { servername: hostname }),
        path: url.pathname + url.search,
        method: options.method ?? "GET",
        headers: Object.fromEntries(headers),
        agent: false,
        signal: options.signal,
      },
      resolve,
    );
    req.once("error", reject);
    req.end(options.body);
  });
}

/** Both declared and streamed sizes are bounded. Callers may opt into a text prefix. */
export async function readPinnedBody(response: IncomingMessage, maxBytes: number, prefix = false) {
  const encoding = response.headers["content-encoding"];
  if (
    (encoding && encoding !== "identity") ||
    (!prefix && Number(response.headers["content-length"]) > maxBytes)
  ) {
    response.destroy();
    throw new OutboundSizeError("Outbound response is encoded or exceeds its size limit");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    if (total + chunk.length > maxBytes) {
      if (!prefix) throw new OutboundSizeError("Outbound response exceeds its size limit");
      chunks.push(chunk.subarray(0, maxBytes - total));
      return Buffer.concat(chunks, maxBytes);
    }
    chunks.push(chunk);
    total += chunk.length;
  }
  return Buffer.concat(chunks, total);
}

export function internalOrigins(raw: string | undefined): string[] {
  return (raw || "").split(",").flatMap((item) => {
    try {
      const url = new URL(item.trim());
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.search ||
        url.hash
      )
        return [];
      return [url.origin];
    } catch {
      return [];
    }
  });
}
