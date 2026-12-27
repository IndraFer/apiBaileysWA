/**
 * Unified outbound sender.
 *
 * Sends from the caller's already selected session, normalizes the receiver
 * into a JID, applies the group policy and forwards the built content to
 * Baileys. Every failure is a MessageSendError carrying a machine-readable code,
 * the offending field and an actionable hint, so a calling LLM can correct
 * itself instead of guessing.
 */
import type { AnyMessageContent, WAMessage } from "@whiskeysockets/baileys";
import sharp from "sharp";
import { fromBufferPromise, type Entry } from "yauzl";
import connectionManager from "@/baileys/connectionManager";
import config from "@/config";
import { validateOutboundUrl } from "@/lib/urlGuard";
import type { UnifiedSendInput } from "@/schemas/message";
import { fetchOutboundMedia, OutboundMediaError } from "@/services/outboundMedia";
import { formatGroup, formatPhone } from "@/utils/phone";

export type SendErrorStatus = 400 | 403 | 404 | 409 | 415 | 429 | 504;

export type SendErrorCode =
  | "INVALID_REQUEST"
  | "SESSION_NOT_CONNECTED"
  | "GROUP_DISABLED"
  | "GROUP_NOT_ALLOWED"
  | "RECEIVER_NOT_ON_WHATSAPP"
  | "MEDIA_URL_BLOCKED"
  | "MEDIA_TYPE_UNSUPPORTED"
  | "MEDIA_MIME_MISMATCH"
  | "MEDIA_FILENAME_INVALID"
  | "SESSION_BUSY"
  | "SEND_TIMEOUT";

export interface SendErrorOptions {
  status?: SendErrorStatus;
  code?: SendErrorCode;
  /** Request field the caller must fix. */
  field?: string;
  /** Actionable next step for the caller (and for an LLM). */
  hint?: string;
  details?: Record<string, unknown>;
  retryable?: boolean;
}

export class MessageSendError extends Error {
  readonly status: SendErrorStatus;
  readonly code: SendErrorCode;
  readonly field?: string;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;
  readonly retryable?: boolean;

  constructor(message: string, options: SendErrorOptions = {}) {
    super(message);
    this.name = "MessageSendError";
    this.status = options.status ?? 400;
    this.code = options.code ?? "INVALID_REQUEST";
    this.field = options.field;
    this.hint = options.hint;
    this.details = options.details;
    this.retryable = options.retryable;
  }
}

/** Bound the HTTP wait, not the transport. Abort only work that has not started sending. */
export async function withTimeout<T>(promise: Promise<T>, ms: number, abort: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const timeout = new MessageSendError("The send operation timed out", {
            status: 504,
            code: "SEND_TIMEOUT",
            hint: "Do not send again blindly. Check delivery, or repeat with the original Idempotency-Key if you provided one.",
            details: { delivery: "unknown" },
            retryable: false,
          });
          reject(timeout);
          abort.abort(timeout);
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Normalize the receiver and enforce the group policy.
 *
 * Group sending is disabled by default: it is the highest-risk pattern for an
 * unofficial WhatsApp client. Enabling it also narrows the targets when an
 * allowlist is configured.
 */
function resolveTarget(input: UnifiedSendInput): { jid: string; isGroup: boolean } {
  const receiver = input.receiver.trim();
  const wantsGroup = input.isGroup || receiver.endsWith("@g.us");
  const lid = /^\d+(?::\d+)?@lid$/.test(receiver);
  const expectedDomain = wantsGroup ? "@g.us" : "@s.whatsapp.net";
  if (receiver.includes("@") && !receiver.endsWith(expectedDomain) && (wantsGroup || !lid)) {
    throw new MessageSendError("Invalid receiver JID for this message", {
      status: 400,
      code: "INVALID_REQUEST",
      field: "receiver",
    });
  }

  if (!wantsGroup) return { jid: lid ? receiver : formatPhone(receiver), isGroup: false };

  const jid = formatGroup(receiver);
  if (!config.messaging.allowGroupSend) {
    throw new MessageSendError(
      "Group messages are disabled (set ALLOW_GROUP_SEND=true to enable)",
      {
        status: 403,
        code: "GROUP_DISABLED",
        field: "receiver",
        hint: "Send to a 1:1 number, or enable ALLOW_GROUP_SEND (and optionally ALLOWED_GROUP_JIDS) on the server and retry.",
        details: { receiver },
      },
    );
  }

  const allowed = config.messaging.allowedGroupJids;
  if (allowed.length > 0) {
    const numeric = jid.replace(/@g\.us$/, "");
    if (!allowed.includes(jid) && !allowed.includes(numeric)) {
      throw new MessageSendError("Group is not in ALLOWED_GROUP_JIDS", {
        status: 403,
        code: "GROUP_NOT_ALLOWED",
        field: "receiver",
        hint: "Ask an administrator to add this group JID to ALLOWED_GROUP_JIDS, or send to an allowlisted group.",
        details: { receiver, groupJid: jid },
      });
    }
  }

  return { jid, isGroup: true };
}

function assertMediaUrl(url: string): void {
  const invalid = validateOutboundUrl(url, { blockInternal: config.media.blockInternal });
  if (invalid) {
    throw new MessageSendError(`Media URL rejected: ${invalid}`, {
      status: 400,
      code: "MEDIA_URL_BLOCKED",
      field: "media.url",
      hint: "Use a public http(s) URL. If the media host is intentionally internal, set MEDIA_BLOCK_INTERNAL=false.",
    });
  }
}

async function mediaBytes(url: string): Promise<Buffer> {
  assertMediaUrl(url);
  try {
    return await fetchOutboundMedia(url);
  } catch (error) {
    if (!(error instanceof OutboundMediaError)) throw error;
    throw new MessageSendError(error.message, { code: "MEDIA_URL_BLOCKED", field: "media.url" });
  }
}

const OPAQUE_MIME = "application/octet-stream";
const OFFICE_TYPES = [
  { part: "word/document.xml", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", extension: ".docx" },
  { part: "xl/workbook.xml", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", extension: ".xlsx" },
  { part: "ppt/presentation.xml", mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", extension: ".pptx" },
] as const;
const MEDIA_EXTENSIONS = {
  "image/jpeg": [".jpg", ".jpeg"],
  "image/png": [".png"],
  "image/gif": [".gif"],
  "image/webp": [".webp"],
  "image/svg+xml": [".svg"],
  "application/pdf": [".pdf"],
  "application/zip": [".zip"],
  [OFFICE_TYPES[0].mime]: [OFFICE_TYPES[0].extension],
  [OFFICE_TYPES[1].mime]: [OFFICE_TYPES[1].extension],
  [OFFICE_TYPES[2].mime]: [OFFICE_TYPES[2].extension],
  [OPAQUE_MIME]: [".bin"],
} satisfies Record<string, string[]>;

type AttachmentMime = keyof typeof MEDIA_EXTENSIONS;
const VERIFIED_EXTENSIONS = new Set(Object.entries(MEDIA_EXTENSIONS)
  .filter(([mime]) => mime !== OPAQUE_MIME).flatMap(([, extensions]) => extensions));
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const PNG_END = Buffer.from("0000000049454e44ae426082", "hex");
const JPEG_SIGNATURE = Buffer.from("ffd8ff", "hex");
const JPEG_END = Buffer.from("ffd9", "hex");
const MAX_IMAGE_PIXELS = 40_000_000;
const MAX_ZIP_ENTRIES = 4096;
const MAX_MANIFEST_BYTES = 128 * 1024;

function xmlAttributes(tag: string): Map<string, string> {
  return new Map(Array.from(tag.matchAll(/\s+([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g),
    ([, key, double, single]) => [key, double ?? single]));
}

async function detectZipMime(bytes: Buffer): Promise<AttachmentMime | null> {
  try {
    const zip = await fromBufferPromise(bytes, { strictFileNames: true });
    try {
      if (zip.entryCount > MAX_ZIP_ENTRIES) return null;
      let manifest: Entry | undefined;
      const names = new Set<string>();
      for await (const entry of zip.eachEntry()) {
        if (names.has(entry.fileName)) return null;
        names.add(entry.fileName);
        if (entry.fileName === "[Content_Types].xml") manifest = entry;
      }
      const office = OFFICE_TYPES.filter(({ part }) => names.has(part));
      if (!manifest || !names.has("_rels/.rels") || office.length !== 1) return "application/zip";
      if (manifest.uncompressedSize > MAX_MANIFEST_BYTES) return null;

      // Read only the bounded manifest, never unpack archive entries to disk.
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of await zip.openReadStreamPromise(manifest)) {
        size += chunk.length;
        if (size > MAX_MANIFEST_BYTES) return null;
        chunks.push(chunk);
      }
      const xml = Buffer.concat(chunks).toString("utf8");
      const { part, mime } = office[0];
      // Match declarations, not strings in comments, CDATA, or processing instructions.
      const tokens = xml.matchAll(/<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<\?[\s\S]*?(?:\?>|$)|<Override\b((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))+)\s*\/>/g);
      for (const [, attributes] of tokens) {
        if (attributes === undefined) continue;
        const attrs = xmlAttributes(attributes);
        if (attrs.get("PartName") === `/${part}` && attrs.get("ContentType") === `${mime}.main+xml`) return mime;
      }
      return "application/zip";
    } finally {
      zip.close();
    }
  } catch {
    return null;
  }
}

function detectSvgMime(bytes: Buffer): AttachmentMime | null | undefined {
  // Recognize a standard UTF-8 SVG root only. Do not render or expand XML.
  const root = bytes.toString("utf8", 0, 16 * 1024)
    .replace(/^\s*(?:<\?xml\s[^?]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*/, "");
  if (!/^<svg(?:\s|\/?>)/.test(root)) return undefined;
  const tag = /^<svg((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*\/?>/.exec(root);
  return tag && xmlAttributes(tag[1]).get("xmlns") === "http://www.w3.org/2000/svg" ? "image/svg+xml" : null;
}

function rasterFormat(bytes: Buffer, header: string): "jpeg" | "png" | "gif" | "webp" | null | undefined {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return bytes.subarray(-12).equals(PNG_END) ? "png" : null;
  if (bytes.subarray(0, 3).equals(JPEG_SIGNATURE)) return bytes.subarray(-2).equals(JPEG_END) ? "jpeg" : null;
  if (header.startsWith("GIF87a") || header.startsWith("GIF89a")) return bytes.at(-1) === 0x3b ? "gif" : null;
  if (header.startsWith("RIFF") && header.endsWith("WEBP")) return bytes.readUInt32LE(4) === bytes.length - 8 ? "webp" : null;
  return undefined;
}

// null means a recognized candidate failed its checks. Only undefined may use opaque delivery.
async function detectAttachmentMime(bytes: Buffer): Promise<AttachmentMime | null | undefined> {
  const header = bytes.toString("latin1", 0, 12);
  if (header.startsWith("%PDF-")) {
    return /^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(header) &&
      /(?:^|[\r\n])%%EOF[\t \r\n]*$/.test(bytes.subarray(-1024).toString("latin1")) ? "application/pdf" : null;
  }
  if (header.startsWith("PK\x03\x04") || header.startsWith("PK\x05\x06")) return detectZipMime(bytes);
  const format = rasterFormat(bytes, header);
  if (format === undefined) return detectSvgMime(bytes);
  if (format === null) return null;

  try {
    const metadata = await sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "warning" }).metadata();
    if (metadata.format === format && metadata.width && metadata.height && metadata.width * metadata.height <= MAX_IMAGE_PIXELS) {
      return `image/${format}`;
    }
  } catch {
    // Do not expose parser messages or forward files whose metadata cannot be read.
  }
  return null;
}

function documentFilename(filename: string | undefined, mime: AttachmentMime): string {
  const extensions: readonly string[] = MEDIA_EXTENSIONS[mime];
  const name = filename?.trim() || "document";
  const extension = /\.[^.]+$/.exec(name)?.[0].toLowerCase();
  const result = extension ? name : `${name}${extensions[0]}`;
  if (result.length > 128 || /[<>:"/\\|?*\p{Cc}\p{Cf}]/u.test(name) || name.startsWith(".") || name.endsWith(".") ||
      (extension && (mime === OPAQUE_MIME ? VERIFIED_EXTENSIONS.has(extension) : !extensions.includes(extension)))) {
    throw new MessageSendError("Filename must be a safe basename with the matching file extension", {
      status: 415, code: "MEDIA_FILENAME_INVALID", field: "media.filename", retryable: false,
    });
  }
  return result;
}

async function attachmentContent(input: UnifiedSendInput): Promise<AnyMessageContent> {
  const bytes = await mediaBytes(input.media?.url ?? "");
  const detected = await detectAttachmentMime(bytes);
  const declared = input.media?.mimetype?.toLowerCase();
  const mime = detected === undefined && declared === OPAQUE_MIME && input.type === "document" ? OPAQUE_MIME : detected;
  if (!mime || (input.type === "image" && mime !== "image/jpeg" && mime !== "image/png")) {
    throw new MessageSendError("The downloaded file is not a supported attachment for this message type", {
      status: 415, code: "MEDIA_TYPE_UNSUPPORTED", field: "media.url", retryable: false,
      hint: "Use JPEG or PNG for image, or a recognized format for document. For unrecognized formats, explicitly use application/octet-stream with type document.",
    });
  }
  if (declared !== undefined && declared !== mime) {
    throw new MessageSendError("Declared media MIME does not match the downloaded file", {
      status: 415, code: "MEDIA_MIME_MISMATCH", field: "media.mimetype", retryable: false,
      hint: "Omit media.mimetype or use the detected MIME.", details: { detectedMime: mime },
    });
  }
  const caption = input.messages;
  return input.type === "image" ? { image: bytes, mimetype: mime, caption } : {
    document: bytes, mimetype: mime, fileName: documentFilename(input.media?.filename, mime), caption,
  };
}

async function contentFor(input: UnifiedSendInput): Promise<AnyMessageContent> {
  switch (input.type) {
    case "image":
    case "document":
      return attachmentContent(input);
    case "location": {
      const location = input.location;
      if (!location) {
        throw new MessageSendError("location is required for location messages", {
          status: 400,
          code: "INVALID_REQUEST",
          field: "location",
          hint: "Provide location.latitude and location.longitude in decimal degrees.",
        });
      }
      return {
        location: {
          degreesLatitude: location.latitude,
          degreesLongitude: location.longitude,
          name: location.name,
          address: location.address,
        },
      };
    }
    default:
      return { text: input.messages ?? "" };
  }
}

export async function sendUnifiedMessage(sessionId: string, input: UnifiedSendInput, signal?: AbortSignal) {
  const { jid, isGroup } = resolveTarget(input);

  const status = connectionManager.getSessionStatus(sessionId);
  if (!status.exists || !status.connected) {
    throw new MessageSendError(`Session "${sessionId}" is not connected`, {
      status: 409,
      code: "SESSION_NOT_CONNECTED",
      hint: "Reconnect the session from Dashboard → Sessions (scan the QR code), then retry this request.",
      details: { session: sessionId, connected: false },
    });
  }

  const session = connectionManager.getSession(sessionId);

  if (!isGroup && !jid.endsWith("@lid")) {
    const exists = await session.isOnWhatsApp(jid);
    signal?.throwIfAborted();
    if (!exists) {
      throw new MessageSendError("The receiver number is not registered on WhatsApp", {
        status: 400,
        code: "RECEIVER_NOT_ON_WHATSAPP",
        field: "receiver",
        hint: "Use the international format with country code and digits only (e.g. 628123456789), and confirm the number has WhatsApp.",
        details: { receiver: jid },
      });
    }
  }

  const content = await contentFor(input);
  signal?.throwIfAborted();
  const result = await session.sendMessage(jid, content, {
    quoted: input.quoted as WAMessage | undefined,
  });

  return {
    messageId: result?.key?.id ?? null,
    to: jid,
    type: input.type,
    timestamp: Number(result?.messageTimestamp ?? Math.floor(Date.now() / 1000)),
  };
}
