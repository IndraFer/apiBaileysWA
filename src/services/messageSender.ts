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
import connectionManager from "@/baileys/connectionManager";
import config from "@/config";
import { validateOutboundUrl } from "@/lib/urlGuard";
import type { UnifiedSendInput } from "@/schemas/message";
import { fetchOutboundMedia, OutboundMediaError } from "@/services/outboundMedia";
import { formatGroup, formatPhone } from "@/utils/phone";

export type SendErrorStatus = 400 | 403 | 404 | 409 | 429 | 504;

export type SendErrorCode =
  | "INVALID_REQUEST"
  | "SESSION_NOT_CONNECTED"
  | "GROUP_DISABLED"
  | "GROUP_NOT_ALLOWED"
  | "RECEIVER_NOT_ON_WHATSAPP"
  | "MEDIA_URL_BLOCKED"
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
      details: { url },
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

async function contentFor(input: UnifiedSendInput): Promise<AnyMessageContent> {
  switch (input.type) {
    case "image":
      return { image: await mediaBytes(input.media?.url ?? ""), caption: input.messages };
    case "document":
      return {
        document: await mediaBytes(input.media?.url ?? ""),
        mimetype: input.media?.mimetype ?? "application/octet-stream",
        fileName: input.media?.filename ?? "document",
        caption: input.messages,
      };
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
