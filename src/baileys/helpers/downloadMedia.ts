import type { proto, WAMessage } from "@whiskeysockets/baileys";
import { ChatMediaError, readChatAttachment } from "@/dashboard/chatMediaCache";
import { getChatAttachment } from "@/dashboard/chatPresentation";
import logger from "@/lib/logger";

const MAX_BATCH_BYTES = 16 * 1024 * 1024;

/** Preserve the legacy base64 map without persisting globally addressable files. */
export async function downloadMediaFromMessages(
  messages: WAMessage[],
): Promise<Record<string, string> | null> {
  const downloaded: Record<string, string> = Object.create(null);
  let remaining = MAX_BATCH_BYTES;
  const deadline = AbortSignal.timeout(30_000);
  for (const message of messages) {
    if (remaining <= 0 || deadline.aborted) break;
    const id = message.key.id;
    const attachment = getChatAttachment(message);
    if (!id || !attachment || Object.hasOwn(downloaded, id)) continue;
    try {
      const bytes = await readChatAttachment(attachment, remaining, deadline);
      remaining -= bytes.length;
      downloaded[id] = bytes.toString("base64");
    } catch (err) {
      if (err instanceof ChatMediaError && err.status === 503) break;
      logger.debug("Could not include message attachment in legacy media response");
    }
  }
  return Object.keys(downloaded).length ? downloaded : null;
}

/** Get media from a stored message already selected by an authorized session. */
export async function getMessageMedia(message: WAMessage): Promise<{
  messageType: string;
  fileName: string;
  caption: string;
  size: { fileLength: proto.Message.IImageMessage["fileLength"]; height: number; width: number };
  mimetype: string;
  base64: string;
} | null> {
  const attachment = getChatAttachment(message);
  if (!attachment || !message.message) return null;
  const bytes = await readChatAttachment(attachment, MAX_BATCH_BYTES);
  const data = attachment.data;
  return {
    messageType: Object.keys(message.message)[0],
    fileName: "fileName" in data ? (data.fileName ?? "") : "",
    caption: "caption" in data ? (data.caption ?? "") : "",
    size: {
      fileLength: data.fileLength,
      height: "height" in data ? (data.height ?? 0) : 0,
      width: "width" in data ? (data.width ?? 0) : 0,
    },
    mimetype: data.mimetype ?? "",
    base64: bytes.toString("base64"),
  };
}
