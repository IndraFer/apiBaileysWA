import type { AnyMessageContent } from "@whiskeysockets/baileys";
import config from "@/config";
import { OutboundSizeError, OutboundTargetError, readPinnedBody, requestPinned } from "@/lib/pinnedHttp";

const LIMIT = 16 * 1024 * 1024;
const MAX_DOWNLOADS = 4;
let downloads = 0;

export class OutboundMediaError extends Error {}

/** Fetch a bounded HTTP attachment. Never hand client-controlled paths to Baileys. */
export async function fetchOutboundMedia(raw: string): Promise<Buffer> {
  if (downloads >= MAX_DOWNLOADS) throw new OutboundMediaError("Media downloads are busy");
  downloads++;
  try {
    const response = await requestPinned(raw, {
      blockInternal: config.media.blockInternal,
      signal: AbortSignal.timeout(15_000),
    });
    const status = response.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      response.destroy();
      throw new OutboundMediaError("Media is unavailable");
    }
    return await readPinnedBody(response, LIMIT);
  } catch (error) {
    if (error instanceof OutboundMediaError) throw error;
    if (error instanceof OutboundTargetError) throw new OutboundMediaError("Media must use an allowed HTTP(S) URL");
    if (error instanceof OutboundSizeError) throw new OutboundMediaError("Media is encoded or exceeds 16 MiB");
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
