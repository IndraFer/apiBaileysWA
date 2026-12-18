import { lookup } from "node:dns/promises";
import { type IncomingMessage, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { AnyMessageContent } from "@whiskeysockets/baileys";
import config from "@/config";
import { isPrivateAddress, validateOutboundUrl } from "@/lib/urlGuard";

const LIMIT = 16 * 1024 * 1024;
const MAX_DOWNLOADS = 4;
let downloads = 0;

export class OutboundMediaError extends Error {}

/** Fetch a bounded HTTP attachment. Never hand client-controlled paths to Baileys. */
export async function fetchOutboundMedia(raw: string): Promise<Buffer> {
  const invalid = validateOutboundUrl(raw, { blockInternal: config.media.blockInternal });
  if (invalid) throw new OutboundMediaError("Media must use an allowed HTTP(S) URL");
  const target = new URL(raw);
  if (target.username || target.password)
    throw new OutboundMediaError("Media URL cannot contain credentials");
  if (downloads >= MAX_DOWNLOADS) throw new OutboundMediaError("Media downloads are busy");
  downloads++;
  try {
    const hostname = target.hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(hostname)
      ? [{ address: hostname }]
      : await lookup(hostname, { all: true });
    if (
      !addresses.length ||
      (config.media.blockInternal && addresses.some(({ address }) => isPrivateAddress(address)))
    ) {
      throw new OutboundMediaError("Media host is not allowed");
    }
    const request = target.protocol === "https:" ? httpsRequest : httpRequest;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      // Dial the validated address, but preserve the virtual host and TLS identity.
      const req = request(
        {
          hostname: addresses[0].address,
          port: target.port || undefined,
          ...(isIP(hostname) ? {} : { servername: hostname }),
          path: target.pathname + target.search,
          headers: { Host: target.host },
          agent: false,
          signal: AbortSignal.timeout(15_000),
        },
        resolve,
      );
      req.once("error", reject);
      req.end();
    });
    const status = response.statusCode ?? 0;
    if (status < 200 || status >= 300 || Number(response.headers["content-length"]) > LIMIT) {
      response.destroy();
      throw new OutboundMediaError("Media is unavailable or exceeds 16 MiB");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of response as AsyncIterable<Buffer>) {
      total += chunk.byteLength;
      if (total > LIMIT) throw new OutboundMediaError("Media exceeds 16 MiB");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    if (error instanceof OutboundMediaError) throw error;
    throw new OutboundMediaError("Could not download media from the URL");
  } finally {
    downloads--;
  }
}

/** Called only with schema-validated message fields. Keep bytes out of REST and queue storage. */
export async function prepareOutboundMessage(
  message: Record<string, unknown>,
): Promise<AnyMessageContent> {
  for (const field of ["image", "video", "audio", "document", "sticker"] as const) {
    const media = message[field] as { url: string } | undefined;
    if (media)
      return { ...message, [field]: await fetchOutboundMedia(media.url) } as AnyMessageContent;
  }
  return message as AnyMessageContent;
}
