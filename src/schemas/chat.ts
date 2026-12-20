/**
 * Zod Validation Schemas — Chat Routes
 */
import { z } from "zod";

export const outboundMediaUrl = z.url({ protocol: /^https?$/ }).max(4096);
const mediaSource = z.strictObject({ url: outboundMediaUrl });
const variants = ["text", "image", "video", "audio", "document", "sticker", "location", "contacts", "poll"] as const;

// Keep network sources explicit and reject SDK-only content/options at the HTTP boundary.
export const outboundMessageSchema = z.strictObject({
  text: z.string().max(65_536).optional(),
  image: mediaSource.optional(),
  video: mediaSource.optional(),
  audio: mediaSource.optional(),
  document: mediaSource.optional(),
  sticker: mediaSource.optional(),
  caption: z.string().max(65_536).optional(),
  mimetype: z.string().max(255).optional(),
  fileName: z.string().max(255).optional(),
  ptt: z.boolean().optional(),
  gifPlayback: z.boolean().optional(),
  viewOnce: z.boolean().optional(),
  mentions: z.array(z.string().max(128)).max(256).optional(),
  location: z.strictObject({
    degreesLatitude: z.number().min(-90).max(90),
    degreesLongitude: z.number().min(-180).max(180),
    name: z.string().max(256).optional(),
    address: z.string().max(512).optional(),
  }).optional(),
  contacts: z.strictObject({
    displayName: z.string().max(256).optional(),
    contacts: z.array(z.strictObject({
      displayName: z.string().max(256).optional(),
      vcard: z.string().max(8192),
    })).min(1).max(50),
  }).optional(),
  poll: z.strictObject({
    name: z.string().min(1).max(1024),
    values: z.array(z.string().min(1).max(1024)).min(2).max(12),
    selectableCount: z.number().int().min(0).max(12).optional(),
  }).optional(),
}).refine((message) => variants.filter((field) => message[field] !== undefined).length === 1, "Provide exactly one supported message type");

export const sendMessageSchema = z.object({
  receiver: z.string().min(1, "Receiver is required"),
  message: outboundMessageSchema,
  isGroup: z.boolean().optional().default(false),
  quoted: z.any().optional(),
});

export const sendMessageStaticSchema = sendMessageSchema.extend({
  sessionId: z.string().min(1, "Session ID is required"),
});

export const sendBulkSchema = z.object({
  messages: z
    .array(
      z.object({
        receiver: z.string().min(1, "Receiver is required"),
        message: outboundMessageSchema,
        delay: z.number().positive().optional(),
      }),
    )
    .min(1, "At least one message is required")
    .max(1000, "Maximum 1000 messages per broadcast"),
});

// The dashboard reviews text to international phone numbers, not arbitrary SDK payloads.
export const dashboardBulkSchema = z.strictObject({
  messages: z
    .array(z.strictObject({
      receiver: z.string().regex(/^[1-9]\d{6,14}$/, "Use an international phone number with its country code"),
      message: z.strictObject({ text: z.string().trim().min(1).max(2000) }),
    }))
    .min(1, "At least one message is required")
    .max(1000, "Maximum 1000 messages per broadcast"),
});

export const forwardMessageSchema = z.object({
  receiver: z.string().min(1, "Receiver is required"),
  isGroup: z.boolean().optional().default(false),
  forward: z.object({
    remoteJid: z.string().min(1),
    id: z.string().min(1),
  }),
});

export const deleteMessageSchema = z.object({
  jid: z.string().min(1, "JID is required"),
  key: z.object({
    remoteJid: z.string().optional(),
    fromMe: z.boolean().optional(),
    id: z.string().min(1),
    participant: z.string().optional(),
  }),
});

export const editMessageSchema = z.object({
  jid: z.string().min(1, "JID is required"),
  key: z.object({
    remoteJid: z.string().optional(),
    fromMe: z.boolean().optional(),
    id: z.string().min(1),
    participant: z.string().optional(),
  }),
  messageContent: z.strictObject({ text: z.string().min(1).max(65_536), mentions: z.array(z.string().max(128)).max(256).optional() }),
});

export const readMessagesSchema = z.object({
  keys: z
    .array(
      z.object({
        remoteJid: z.string().optional(),
        fromMe: z.boolean().optional(),
        id: z.string().min(1),
        participant: z.string().optional(),
      }),
    )
    .min(1, "At least one message key is required"),
});

export const presenceSchema = z.object({
  type: z.enum(["available", "unavailable", "composing", "recording", "paused"]),
  jid: z.string().optional(),
});

export const onWhatsAppSchema = z.object({
  jids: z
    .array(z.string().min(1))
    .min(1, "At least one JID is required")
    .max(500, "Maximum 500 JIDs per check"),
});

export const chatModifySchema = z.object({
  mod: z.record(z.string(), z.unknown()),
  jid: z.string().min(1, "JID is required"),
});

export const fetchHistorySchema = z.object({
  count: z.number().int().positive().max(1000),
  oldestMsgKey: z.object({
    remoteJid: z.string().optional(),
    fromMe: z.boolean().optional(),
    id: z.string().min(1),
  }),
  oldestMsgTimestamp: z.number(),
});

export const sendReceiptsSchema = z.object({
  keys: z
    .array(
      z.object({
        remoteJid: z.string().optional(),
        fromMe: z.boolean().optional(),
        id: z.string().min(1),
      }),
    )
    .min(1),
  type: z.string().optional().default("read"),
});

export const downloadMediaSchema = z.object({
  remoteJid: z.string().min(1, "Remote JID is required"),
  messageId: z.string().min(1, "Message ID is required"),
});

export const sendReactionSchema = z.object({
  jid: z.string().min(1, "JID is required"),
  messageId: z.string().min(1, "Message ID is required"),
  text: z.string().min(1, "Reaction text/emoji is required"),
});

export const sendPollSchema = z.object({
  receiver: z.string().min(1, "Receiver is required"),
  name: z.string().min(1, "Poll name is required"),
  values: z.array(z.string()).min(2, "At least two options are required"),
  selectableCount: z.number().int().positive().optional().default(1),
});

/** AI -> human takeover request. */
export const handoffSchema = z
  .object({
    conversationId: z.string().min(5, "conversationId is required"),
    reason: z.string().max(200).optional(),
    pauseMinutes: z.number().int().min(1).max(1440).optional(),
  })
  .strict();
