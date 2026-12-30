import { createHash, createHmac, randomUUID } from "node:crypto";
import { setTimeout as sleepWithSignal } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import makeWASocket, {
  type AnyMessageContent,
  type BaileysEventMap,
  Browsers,
  type ChatModification,
  type ConnectionState,
  DisconnectReason,
  delay,
  fetchLatestBaileysVersion,
  generateMessageIDV2,
  isRealMessage,
  jidNormalizedUser,
  type MessageReceiptType,
  makeCacheableSignalKeyStore,
  type ParticipantAction,
  type proto,
  toNumber,
  type WAMessage,
  WAMessageStatus,
  type WAPresence,
} from "@whiskeysockets/baileys";
import { LRUCache } from "lru-cache";
import NodeCache from "node-cache";
import { toDataURL } from "qrcode";
import { type AuthStateResult, useAuthState } from "@/baileys/authState";
import { recoveryAccountOf } from "@/baileys/recoveryIdentity";
import { downloadMediaFromMessages } from "@/baileys/helpers/downloadMedia";
import {
  type MessageReaction,
  reactionContent,
  reactionFromMessage,
} from "@/baileys/helpers/messageReaction";
import { isSystemMessage, shouldIgnoreJid } from "@/baileys/helpers/shouldIgnoreJid";
import { downloadImageForVision } from "@/baileys/helpers/visionMedia";
import { humanizeReadBeforeReply, resolveHumanizeOptions } from "@/baileys/replyEngine";
import { MemoryStore } from "@/baileys/store/memoryStore";
import type { SessionHealth, SessionMetadata, SessionOptions, WebhookPayload } from "@/baileys/types";
import config from "@/config";
import eventBus from "@/dashboard/eventBus";
import logger, { baileysLogger, deepSanitizeObject } from "@/lib/logger";
import { OutboundTargetError, requestPinned, resolveHttpTarget, validateHttpTarget } from "@/lib/pinnedHttp";
import { activeWebhookSecrets } from "@/lib/webhookSecrets";
import { generateAgentReply, type ResolvedAiConfig, resolveAiConfig } from "@/services/aiAgent";
import { type HistoryEntry, selectHistory } from "@/services/aiHistory";
import {
  appendMessage,
  buildMemoryBlock,
  type MemoryScope,
  observeConversation,
  seedFromHistory,
  sweepGroupDigests,
} from "@/services/aiMemory";
import { recordDecision, recordUsage } from "@/services/aiMetrics";
import {
  consumeSendQuota,
  isReceiverAllowed,
  type ResolvedSendMessageConfig,
} from "@/services/aiSendTool";
import {
  fallbackStaticAllowed,
  primaryStaticAllowed,
  resolveAutoReplyConfig,
  resolveAutoReplyPolicy,
  staticWindowMatches,
} from "@/services/autoReply";
import { splitReplyIntoBubbles, stripBubbleMarkers } from "@/services/bubbleSplitter";
import {
  chatHandoverStatus,
  handoverDeadlines,
  isChatRoomJid,
  isHandoverClosingText,
  noteChatHandoverActivity,
  readChatRoomWork,
  requestChatHandover,
  resolveChatHandover,
} from "@/services/chatRoomWork";
import {
  ConversationRouter,
  type ConversationRouterOptions,
  type RouterGeneration,
} from "@/services/conversationRouter";
import {
  isStaticReplyAllowed,
  resolveGroupReply,
  shouldReplyToGroupMessage,
} from "@/services/groupReply";
import {
  recordDisconnect,
  recordInboundSample,
  recordReconnect,
  recordReconnectFailure,
  recordSendSample,
  recordSendTimeout,
} from "@/services/healthMetrics";
import { extractMediaInfo, mediaDescriptor } from "@/services/inboundMedia";
import { collectLinkContext } from "@/services/linkPreview";
import { clearTakeover, getTakeoverUntil, setTakeover } from "@/services/manualTakeover";
import { matchOtpFilter, resolveOtpFilter } from "@/services/otpFilter";
import { sanitizeUserText, scanUserText } from "@/services/promptGuard";
import type { ToolExecution } from "@/services/ragTools";
import { isAiWindowActive, resolveRoutingConfig } from "@/services/routing";
import { addToDeadLetter } from "@/services/webhookDeadLetter";
import { addWebhookLog } from "@/services/webhookLog";
import { webhookCircuitBreaker, webhookQueue, webhookRateLimiter } from "@/services/webhookQueue";
import { asyncSleep, distributedDelay, randomDelay } from "@/utils/asyncSleep";
import { formatPhone } from "@/utils/phone";
import { errorToString } from "@/utils/validation";

type AiReplyInput = Parameters<ConversationRouterOptions["generateReply"]>[0];

const msgRetryCounterCache = new NodeCache({
  stdTTL: 3600,
  checkperiod: 600,
});

const autoReplyCooldownCache = new NodeCache({
  stdTTL: 300,
  checkperiod: 60,
});

const autoReplyBurstCache = new NodeCache({
  stdTTL: 30,
  checkperiod: 30,
});

export class BaileysNotConnectedError extends Error {
  constructor() {
    super("Session is not connected");
  }
}

export class HumanTakeoverError extends Error {
  constructor(
    readonly until: number | null,
    message = "Human takeover is active for this conversation",
  ) {
    super(message);
  }
}

class AutomaticReplyCancelledError extends Error {
  constructor() {
    super("Automatic reply was cancelled before sending");
  }
}

const LOGGER_OMIT_KEYS = [
  "qr",
  "qrDataUrl",
  "fileSha256",
  "jpegThumbnail",
  "fileEncSha256",
  "scansSidecar",
  "midQualityFileSha256",
  "mediaKey",
  "senderKeyHash",
  "recipientKeyHash",
  "messageSecret",
  "thumbnailSha256",
  "thumbnailEncSha256",
  "appStateSyncKeyShare",
  // Per-number AI credentials (encrypted blob) and any plaintext variant
  // passed by the dashboard must never reach the logs.
  "credentials",
  "credentialsJson",
  "apiKey",
  "authorization",
];

/**
 * Minimal printf-style formatting for the router logger adapter
 * (pino's typings do not accept a variadic string overload here).
 */
function formatLog(message: string, args: unknown[]): string {
  let index = 0;
  return message.replace(/%[sd]/g, () => {
    const value = args[index];
    index += 1;
    if (typeof value === "string") return value;
    if (value === undefined) return "?";
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  });
}

/**
 * Extract the human-readable text of a message (plain text or media caption).
 * Returns null for anything without text, so callers can skip it.
 */
function extractMessageText(message: WAMessage): string | null {
  const content = message.message;
  if (!content) return null;
  const text =
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.documentWithCaptionMessage?.message?.documentMessage?.caption ||
    null;
  return typeof text === "string" && text.trim() ? text.trim() : null;
}

/**
 * Parse an HTTP Retry-After header (seconds or HTTP-date) into milliseconds.
 * Returns undefined when absent/unparseable so callers fall back to their
 * own backoff schedule.
 */
function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    // Cap at 5 minutes so a misbehaving server can't stall the queue forever.
    return Math.min(Math.round(seconds * 1000), 300000);
  }
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    const ms = parsed - Date.now();
    return ms > 0 ? Math.min(ms, 300000) : undefined;
  }
  return undefined;
}

/** Fast, no-I/O check before a webhook enters the queue. */
export function validateWebhookTarget(webhookUrl: string): string | null {
  try {
    validateHttpTarget(webhookUrl, config.webhook);
    return null;
  } catch (err) {
    return errorToString(err);
  }
}

/** Check DNS for diagnostics. Actual deliveries resolve and dial in one operation. */
export async function resolveWebhookTarget(webhookUrl: string): Promise<string | null> {
  try {
    await resolveHttpTarget(webhookUrl, config.webhook, AbortSignal.timeout(5_000));
    return null;
  } catch (err) {
    return errorToString(err);
  }
}

async function postWebhook(
  url: string,
  headers: Record<string, string>,
  body: string | ArrayBuffer,
  timeoutMs: number,
) {
  const response = await requestPinned(url, {
    blockInternal: config.webhook.blockInternal,
    internalOrigins: config.webhook.internalOrigins,
    method: "POST",
    headers,
    body: typeof body === "string" ? body : new Uint8Array(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const status = response.statusCode ?? 0;
  const retryAfter = response.headers["retry-after"] ?? null;
  response.destroy(); // Webhooks acknowledge in headers; do not buffer response bodies.
  return { status, retryAfter, ok: status >= 200 && status < 300 };
}

/** Per-session sliding window for the built-in AI send tool. */
const aiSendWindows = new Map<string, number[]>();

export class BaileysConnection {
  public sessionId: string;
  private options: SessionOptions;
  private socket: ReturnType<typeof makeWASocket> | null = null;
  private authResult: AuthStateResult | null = null;
  private store: MemoryStore;
  private reconnectCount = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private _nextRetryAt: number | null = null;
  private closing: Promise<void> | null = null;
  private presenceOfflineTimer: ReturnType<typeof setTimeout> | null = null;
  private presenceOnline = false;
  private presenceOfflineDue = false;
  private presenceActivity = 0;
  private readonly typingLeases = new Map<string, ReturnType<typeof setTimeout>>();
  /** Last time a "composing" presence was sent per chat (for presence dedupe). */
  private lastComposingAt = new Map<string, number>();
  /**
   * Message ids sent through this API. `fromMe` messages outside this set were
   * typed by a human (dashboard, phone, or WhatsApp Web), which is how human
   * activity is detected without a separate presence service.
   */
  /** Ids of messages this API sent, with the time, so they age out by clock. */
  private apiSentAt = new Map<string, number>();
  private forwardedReactions = new LRUCache<string, true>({ max: 4096, ttl: 10 * 60_000 });
  /** Consecutive blocked messages per conversation (abuse control). */
  private guardStrikes = new Map<string, number>();
  /** Per-conversation debounce and human-pause state machine. */
  private aiRouter: ConversationRouter;
  private activeAiTurns = new Map<string, () => void>();
  private _isConnected = false;
  private _qrCode: string | null = null;
  private _pairingCode: string | null = null;
  private failure: Pick<SessionHealth, "state" | "reason"> | null = null;
  private recoveryVerified = false;
  /** LIDs already resolved on this connection; unresolved IDs are retried. */
  private lidResolved = new Set<string>();
  /** Deduplicates concurrent reconciliation requests. */
  private lidReconcileInFlight: Promise<void> | null = null;
  /** Periodic group digest sweep; only runs when the session enables it. */
  private digestTimer: ReturnType<typeof setInterval> | null = null;
  private handoverTimer: ReturnType<typeof setInterval> | null = null;
  /** Locked split plans and per-part delivery state per AI turn (`ai_auto_<conv>_<msg>`). */
  private readonly bubbleTurnPlans = new LRUCache<
    string,
    {
      turnId: string;
      bubbles: string[];
      parts: Map<number, "sent" | "uncertain">;
      closed: boolean;
    }
  >({
    max: 2000,
    ttl: 15 * 60 * 1000,
  });
  /** Maps sent WhatsApp message ID -> AI turn ID for exact history coalescing. */
  private readonly aiBubbleTurnByMessageId = new LRUCache<string, string>({
    max: 4000,
    ttl: 12 * 60 * 60 * 1000,
  });
  /** Active inter-bubble delay abort controllers, keyed by room JID / alias. */
  private readonly activeDeliveryAborts = new Map<string, Set<AbortController>>();

  constructor(sessionId: string, options: SessionOptions) {
    this.sessionId = sessionId;
    this.options = options;
    this.store = new MemoryStore({ sessionId });
    this.aiRouter = new ConversationRouter({
      sessionId,
      getRouting: () => resolveRoutingConfig(this.options.routing),
      isAiEligible: () => this.isAiEligible(),
      generateReply: (input) => this.generateCurrentAiReply(input),
      deliver: async (conversationId, text, lastMessage) => {
        await this.deliverAiReply(conversationId, text, lastMessage);
      },
      onFollowUp: (conversationId) => {
        this.abortActiveDelivery([conversationId]);
      },
      onFailure: async (conversationId, lastMessage) => {
        // Groups are AI-only unless the operator explicitly opted into the
        // static fallback for them.
        const groupReply = resolveGroupReply(this.options.groupReply);
        if (
          !isStaticReplyAllowed(conversationId, {
            fallbackToStatic: groupReply.fallbackToStatic,
          })
        ) {
          logger.debug(
            "[%s] Static fallback suppressed in group %s",
            this.sessionId,
            conversationId,
          );
          return;
        }
        const autoReply = resolveAutoReplyConfig(this.options.autoReply);
        if (!autoReply.enabled) return;
        const policy = resolveAutoReplyPolicy(autoReply);
        // A "window" policy keeps its fallback inside the configured hours too,
        // so an away message never appears mid-day.
        if (!fallbackStaticAllowed(policy, staticWindowMatches(autoReply))) {
          logger.debug(
            "[%s] Static fallback skipped for %s: policy %s does not apply",
            this.sessionId,
            conversationId,
            policy,
          );
          return;
        }
        if (!(await this.sendAutomaticReply(conversationId, autoReply.message, lastMessage))) {
          return;
        }
        recordDecision({
          sessionId: this.sessionId,
          conversationId,
          route: "static",
          reason: "ai_failed",
        });
      },
      logger: {
        debug: (message, ...args) => logger.debug(formatLog(message, args)),
        info: (message, ...args) => logger.info(formatLog(message, args)),
        warn: (message, ...args) => logger.warn(formatLog(message, args)),
      },
    });
  }

  get isConnected(): boolean {
    return this._isConnected && this.socket !== null;
  }

  get qrCode(): string | null {
    return this._qrCode;
  }

  get pairingCode(): string | null {
    return this._pairingCode;
  }

  get nextRetryAt(): number | null {
    return this._nextRetryAt;
  }

  get sessionHealth(): SessionHealth {
    const pairingMethod = !this.recoveryVerified && !this.failure ? this.options.recoveryPairingMethod ?? null : null;
    const state = this.isConnected ? "connected" : this.nextRetryAt !== null ? "retry_scheduled" :
      this.failure?.state ?? (pairingMethod || this.qrCode || this.pairingCode ? "pairing" : "connecting");
    return { connected: this.isConnected, state, reason: this.failure?.reason ?? null, nextRetryAt: this.nextRetryAt, pairingMethod };
  }

  private get recoveryPending(): boolean {
    return !this.isConnected && Boolean(this.options?.recoveryAccount);
  }

  get user() {
    return this.recoveryPending ? null : this.socket?.user ?? null;
  }

  updateOptions(options: Partial<SessionOptions>) {
    this.options = { ...this.options, ...options };
  }

  getOptions(): SessionOptions {
    return { ...this.options };
  }

  getSessionMetadata(): SessionMetadata {
    return {
      recoveryAccount: this.options.recoveryAccount,
      ownerId: this.options.ownerId,
      sessionName: this.options.sessionName,
      clientName: this.options.clientName,
      webhookUrl: this.options.webhookUrl,
      webhookSecret: this.options.webhookSecret,
      webhookSecretPrevious: this.options.webhookSecretPrevious,
      webhookSecretPreviousExpiresAt: this.options.webhookSecretPreviousExpiresAt,
      webhookEvents: this.options.webhookEvents,
      includeMedia: this.options.includeMedia,
      syncFullHistory: this.options.syncFullHistory,
      autoReply: this.options.autoReply,
      routing: this.options.routing,
      ai: this.options.ai,
      groupReply: this.options.groupReply,
      groupMemory: this.options.groupMemory,
      autoReadMessages: this.options.autoReadMessages,
      autoMarkOnline: this.options.autoMarkOnline,
      rejectCalls: this.options.rejectCalls,
    };
  }

  async connect(): Promise<{ qrCode?: string; pairingCode?: string }> {
    if (this.socket || this.closing) return {};

    // Single source of truth: reuse getSessionMetadata() so per-number config
    // (autoReply, routing, ai) is never dropped/overwritten on reconnect.
    const metadata: SessionMetadata = this.getSessionMetadata();

    this.authResult = await useAuthState(this.sessionId, metadata);
    const { state, saveCreds } = this.authResult;
    const expectedAccount = this.options.recoveryAccount;
    const matchesAccount = () => !expectedAccount || recoveryAccountOf(state.creds.me?.id) === expectedAccount;
    this.recoveryVerified = Boolean(!this.options.recoveryPairingMethod || state.creds.account);
    if (expectedAccount && (state.creds.me ? !matchesAccount() : !this.options.recoveryPairingMethod)) {
      throw new Error("Saved WhatsApp auth is missing or does not match the recovery account");
    }
    const verifiedAccount = () => this.recoveryVerified && matchesAccount();

    let version: [number, number, number] | undefined;
    try {
      const result = await fetchLatestBaileysVersion();
      version = result.version;
      logger.info(
        "[%s] Using WA v%s (isLatest: %s)",
        this.sessionId,
        version.join("."),
        result.isLatest,
      );
    } catch (error) {
      logger.warn(
        "[%s] Failed to fetch WA version, using default: %s",
        this.sessionId,
        errorToString(error),
      );
    }

    // Load store from file
    await this.store.readFromFile();
    if (this.closing) return {};

    const { autoConnect } = config.baileys;
    let socket: ReturnType<typeof makeWASocket>;
    try {
      socket = makeWASocket({
        autoConnect,
        // Explicit startup must not enable a second reconnect loop.
        ...(!autoConnect ? { reconnect: false } : {}),
        version,
        printQRInTerminal: false,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore({
            ...state.keys,
            set: (data) => this.writeAuth(() => verifiedAccount() ? state.keys.set(data) : undefined),
          }, baileysLogger),
        },
        logger: baileysLogger,
        msgRetryCounterCache,
        generateHighQualityLinkPreview: true,
        browser: Browsers.windows(this.options.clientName || "Chrome"),
        syncFullHistory: this.options.syncFullHistory ?? false,
        shouldIgnoreJid: (jid: string) => shouldIgnoreJid(jid),
        getMessage: async (key) => {
          if ((expectedAccount && !this.isConnected) || !key.remoteJid || !key.id) return undefined;
          const msg = this.store.getMessage(key.remoteJid, key.id);
          return msg?.message || undefined;
        },
      });
    } catch (error) {
      logger.error("[%s] Failed to create socket: %s", this.sessionId, errorToString(error));
      if (this.reconnectCount > 0 || expectedAccount) throw error;
      this.options.onConnectionClose?.();
      return {};
    }

    this.socket = socket;
    this.addLifecycleListeners(socket, async () => {
      if (this.options.recoveryPairingMethod) delete state.creds.pairingCode;
      await saveCreds();
    }, verifiedAccount, Boolean(expectedAccount));
    if (!expectedAccount) this.bindSessionEvents(socket);

    const phoneNumber = this.options.phoneNumber;
    const firstQr =
      this.options.usePairingCode && phoneNumber && !state.creds.registered && !state.creds.account
        ? socket
            .waitForConnectionUpdate(async (update) => Boolean(update.qr))
            .then(
              () => true,
              () => false, // The close handler owns retries if no QR arrived.
            )
        : null;
    if (!autoConnect) this.startSocket(socket);

    if (phoneNumber && firstQr && (await firstQr) && this.socket === socket) {
      const code = await socket.requestPairingCode(phoneNumber);
      if (this.socket !== socket) return {};
      this._pairingCode = code;
      return { pairingCode: code };
    }

    return {};
  }

  private startSocket(socket: ReturnType<typeof makeWASocket>) {
    // connect() waits for login, which may need a QR or pairing code first.
    void socket
      .connect()
      .catch(async (error: Error) => {
        // A normal connection failure has already emitted 'close'. If startup
        // failed before that event, close the socket through the same path.
        if (this.socket === socket) await socket.end(error);
      })
      .catch((error) => {
        logger.error(
          "[%s] Socket startup cleanup failed: %s",
          this.sessionId,
          errorToString(error),
        );
      });
  }

  private readonly authWrites = new Set<Promise<void>>();

  private async writeAuth(write: () => void | Promise<void>): Promise<void> {
    if (this.closing) return;
    const pending = Promise.resolve(write());
    this.authWrites.add(pending);
    try {
      await pending;
    } finally {
      this.authWrites.delete(pending);
    }
  }

  private addLifecycleListeners(
    socket: ReturnType<typeof makeWASocket>,
    saveCreds: () => Promise<void>,
    matchesAccount: () => boolean,
    recovering: boolean,
  ) {
    let codeRequested = false;
    socket.ev.on("creds.update", async ({ account, me }) => {
      if (this.socket !== socket) return;
      // requestPairingCode sets creds.me from the supplied number before WA confirms pairing.
      if (!this.recoveryVerified && (!account || !me)) return;
      if (recovering && me && recoveryAccountOf(me.id) !== this.options.recoveryAccount) {
        return this.stopRecovery("account_mismatch");
      }
      this.recoveryVerified = true;
      if (this.options.recoveryPairingMethod) this._pairingCode = null;
      if (matchesAccount()) await this.writeAuth(saveCreds);
    });
    socket.ev.on("connection.update", async (update) => {
      if (this.socket !== socket) return;
      if (recovering && !this.isConnected && update.connection === "open") {
        if (!matchesAccount()) return this.stopRecovery("account_mismatch");
        this.bindSessionEvents(socket);
      } else if (recovering && !this.isConnected && update.connection !== "close") {
        if (update.isNewLogin) this._qrCode = null;
        if (!update.qr || this.recoveryVerified) return;
        if (this.options.recoveryPairingMethod === "qr") {
          const image = await toDataURL(update.qr);
          if (this.socket === socket && !this.recoveryVerified) this._qrCode = image;
        } else if (this.options.recoveryPairingMethod === "code" && !codeRequested) {
          codeRequested = true;
          await this.requestRecoveryCode(socket);
        }
        return;
      }
      await this.handleConnectionUpdate(update);
    });
  }

  private async requestRecoveryCode(socket: ReturnType<typeof makeWASocket>) {
    const phone = this.options.recoveryAccount;
    if (!phone) return this.stopRecovery("pairing_code_failed");
    try {
      const code = await socket.requestPairingCode(phone);
      if (this.socket === socket && !this.recoveryVerified) this._pairingCode = code;
    } catch {
      if (this.socket === socket && !this.recoveryVerified) await this.stopRecovery("pairing_code_failed");
    }
  }

  private async stopRecovery(reason: "account_mismatch" | "pairing_code_failed" | "pairing_interrupted") {
    this.failure = { state: "pair_required", reason };
    this._qrCode = null;
    this._pairingCode = null;
    this._isConnected = false;
    this.publishConnectionHealth("close");
    await this.close();
  }

  private bindSessionEvents(socket: ReturnType<typeof makeWASocket>) {
    if (this.socket !== socket) return;
    this.store.bind(socket.ev);
    // Message events
    this.socket.ev.on("messages.upsert", async (m) => {
      const startedAt = Date.now();
      let ok = true;
      try {
        await this.handleMessagesUpsert(m);
      } catch (error) {
        ok = false;
        throw error;
      } finally {
        recordInboundSample(Date.now() - startedAt, ok);
      }
    });

    this.socket.ev.on("messages.update", async (m) => {
      await this.handleMessagesUpdate(m);
    });

    this.socket.ev.on("messages.delete", (m) => {
      this.sendToWebhook({ sessionId: this.sessionId, event: "messages.delete", data: m });
    });

    this.socket.ev.on("messages.reaction", (reactions) => this.forwardReactions(reactions));

    this.socket.ev.on("messages.media-update", (m) => {
      this.sendToWebhook({ sessionId: this.sessionId, event: "messages.media-update", data: m });
    });

    this.socket.ev.on("message-receipt.update", async (m) => {
      await this.handleMessageReceiptUpdate(m);
    });

    // Chat events
    this.socket.ev.on("chats.upsert", (c) => {
      this.sendToWebhook({ sessionId: this.sessionId, event: "chats.upsert", data: c });
    });

    this.socket.ev.on("chats.update", (c) => {
      this.sendToWebhook({ sessionId: this.sessionId, event: "chats.update", data: c });
    });

    this.socket.ev.on("chats.delete", (c) => {
      this.sendToWebhook({ sessionId: this.sessionId, event: "chats.delete", data: c });
    });

    // Contact events
    this.socket.ev.on("contacts.upsert", (c) => {
      this.sendToWebhook({ sessionId: this.sessionId, event: "contacts.upsert", data: c });
    });

    this.socket.ev.on("contacts.update", (c) => {
      this.sendToWebhook({ sessionId: this.sessionId, event: "contacts.update", data: c });
    });

    // Group events
    this.socket.ev.on("groups.upsert", (g) => {
      this.sendToWebhook({ sessionId: this.sessionId, event: "groups.upsert", data: g });
    });

    this.socket.ev.on("groups.update", (g) => {
      this.sendToWebhook({ sessionId: this.sessionId, event: "groups.update", data: g });
    });

    this.socket.ev.on("group-participants.update", (g) => {
      this.sendToWebhook({
        sessionId: this.sessionId,
        event: "group-participants.update",
        data: g,
      });
    });

    // Presence & labels
    // Presence state tracking to filter anomalous "paused" events
    /**
     * Map: chatJid -> userJid -> lastPresenceType
     * Example: presenceState[chatJid][userJid] = "composing" | "recording" | "paused" | ...
     */
    const presenceState = new LRUCache<string, number>({
      max: 1000,
      ttl: 1000 * 60 * 60, // 1 hour TTL
    });

    this.socket.ev.on("presence.update", (p) => {
      // Throttle presence webhook events (often very noisy)
      const now = Date.now();
      const last = presenceState.get(p.id) || 0;
      // Emit if offline -> online, or if it's been more than 5 seconds since last update
      const shouldEmit = p.presences[p.id]?.lastKnownPresence === "available" || now - last > 5000;

      if (shouldEmit) {
        presenceState.set(p.id, now);
        this.sendToWebhook({ sessionId: this.sessionId, event: "presence.update", data: p });
      }
    });

    this.socket.ev.on("call", async (calls) => {
      this.sendToWebhook({ sessionId: this.sessionId, event: "call", data: calls });

      if (this.options.rejectCalls ?? config.simulation.rejectCalls) {
        for (const call of calls) {
          if (call.status === "offer") {
            try {
              await this.socket?.rejectCall(call.id, call.from);
              logger.info("[%s] Auto-rejected call from %s", this.sessionId, call.from);
            } catch (err) {
              logger.error(
                "[%s] Failed to reject call from %s: %s",
                this.sessionId,
                call.from,
                errorToString(err),
              );
            }
          }
        }
      }
    });

    this.socket.ev.on("labels.edit", (l) => {
      this.sendToWebhook({ sessionId: this.sessionId, event: "labels.edit", data: l });
    });

    this.socket.ev.on("labels.association", (l) => {
      this.sendToWebhook({ sessionId: this.sessionId, event: "labels.association", data: l });
    });

    // Blocklist
    this.socket.ev.on("blocklist.set", (b) => {
      this.sendToWebhook({ sessionId: this.sessionId, event: "blocklist.set", data: b });
    });

    this.socket.ev.on("blocklist.update", (b) => {
      this.sendToWebhook({ sessionId: this.sessionId, event: "blocklist.update", data: b });
    });

    // History sync
    this.socket.ev.on("messaging-history.set", (h) => {
      if (this.options.syncFullHistory) {
        this.sendToWebhook({ sessionId: this.sessionId, event: "messaging-history.set", data: h });
      }
    });
  }

  // ──────────────────────────────────────
  // Event Handlers
  // ──────────────────────────────────────

  private async handleConnectionUpdate(update: Partial<ConnectionState>) {
    const { connection, lastDisconnect, qr } = update;
    if (update.receivedPendingNotifications && !this.handoverTimer) {
      // Offline notifications have been flushed. Never auto-close based on
      // the saved last reply before WhatsApp has delivered the backlog.
      this.handoverTimer = setInterval(() => this.sweepHandovers(), 30_000);
      this.handoverTimer.unref?.();
    }

    if (connection === "open") {
      this._isConnected = true;
      this._qrCode = null;
      this._pairingCode = null;
      this.failure = null;
      this.reconnectCount = 0;
      // Baileys announces availability on open, outside sendPresenceUpdate().
      if (this.socket) this.armPresenceOffline(this.socket);
      this.publishConnectionHealth("open");
      recordReconnect(this.sessionId);
      logger.info("[%s] Connected successfully", this.sessionId);
      this.lidResolved.clear();
      await this.reconcileLidRooms();
      if (this.isConnected) this.startDigestSweep();
      return;
    }

    if (connection === "close") {
      this.resetPresence();
      this._isConnected = false;
      this._qrCode = null;
      this.lidResolved.clear();
      this.lidReconcileInFlight = null;
      this.stopDigestSweep();
      this.stopHandoverSweep();
      const error = lastDisconnect?.error as { output?: { statusCode?: number } } | undefined;
      const statusCode = error?.output?.statusCode;
      recordDisconnect(this.sessionId);
      if (this.options.recoveryPairingMethod && !this.recoveryVerified) return this.stopRecovery("pairing_interrupted");
      this._pairingCode = null;
      this.failure = this.classifyDisconnect(statusCode);
      const delayMs = this.reconnectDelay(statusCode);
      if (delayMs !== null) {
        const socket = this.socket;
        this.socket = null;
        // With explicit startup, a transport close leaves the Baileys socket alive.
        await socket?.destroy();
        // Pair-success can request a restart before its credentials are written.
        if (this.authWrites.size) await Promise.allSettled(this.authWrites);
        if (!this.closing) {
          this.scheduleReconnect(delayMs);
          this.publishConnectionHealth("close");
        }
        return;
      }

      this.publishConnectionHealth("close");
      logger.info(
        "[%s] Connection closed permanently (statusCode: %d)",
        this.sessionId,
        statusCode ?? 0,
      );
      await this.close();
      return;
    }

    if (qr) {
      this._qrCode = await toDataURL(qr);
      this.sendToWebhook({
        sessionId: this.sessionId,
        event: "connection.update",
        data: { ...update, qrDataUrl: this._qrCode },
      });
      return;
    }

    this.sendToWebhook({
      sessionId: this.sessionId,
      event: "connection.update",
      data: update,
    });
  }

  private publishConnectionHealth(connection: "open" | "close") {
    void this.sendToWebhook({
      sessionId: this.sessionId,
      event: "connection.update",
      data: { connection, ...this.sessionHealth },
    }).catch(() => logger.warn("[%s] Could not enqueue connection webhook", this.sessionId));
  }

  private classifyDisconnect(code?: number): NonNullable<BaileysConnection["failure"]> {
    switch (code) {
      case DisconnectReason.loggedOut: return { state: "pair_required", reason: "logged_out" };
      case DisconnectReason.connectionReplaced: return { state: "disconnected", reason: "connection_replaced" };
      case DisconnectReason.forbidden: return { state: "disconnected", reason: "forbidden" };
      case DisconnectReason.multideviceMismatch: return { state: "disconnected", reason: "incompatible_device" };
      case DisconnectReason.restartRequired: return { state: "disconnected", reason: "restart_required" };
      default: return { state: "disconnected", reason: "connection_lost" };
    }
  }

  private reconnectDelay(statusCode?: number): number | null {
    const { maxRetries, reconnectInterval } = config.baileys;
    if (maxRetries === 0 || this.closing) return null;
    switch (statusCode) {
      case DisconnectReason.loggedOut:
      case DisconnectReason.connectionReplaced:
      case DisconnectReason.badSession:
      case DisconnectReason.multideviceMismatch:
      case DisconnectReason.forbidden:
        return null;
    }
    if (maxRetries === -1 || this.reconnectCount < maxRetries) {
      return statusCode === DisconnectReason.restartRequired ? 0 : reconnectInterval;
    }

    const creds = this.authResult?.state.creds;
    // Do not keep retrying a pending QR for hours. Only established sessions
    // get the three longer attempts after a temporary disconnect.
    if (!creds?.registered && !creds?.me) return null;
    if (
      statusCode !== undefined &&
      statusCode !== DisconnectReason.connectionLost &&
      statusCode !== DisconnectReason.connectionClosed &&
      statusCode !== DisconnectReason.restartRequired &&
      statusCode !== DisconnectReason.unavailableService
    )
      return null;
    const longAttempt = this.reconnectCount - maxRetries + 1;
    return longAttempt <= 3 ? longAttempt * 30 * 60_000 : null;
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.closing) return;
    this.reconnectCount++;
    this._nextRetryAt = Date.now() + delayMs;
    logger.info(
      "[%s] Reconnect attempt %d scheduled in %d ms",
      this.sessionId,
      this.reconnectCount,
      delayMs,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._nextRetryAt = null;
      this.failure = null;
      void this.connect()
        .catch(async (err) => {
          recordReconnectFailure();
          logger.error("[%s] Reconnection failed: %s", this.sessionId, errorToString(err));
          const nextDelay = this.reconnectDelay();
          if (this.closing) return;
          this.failure = { state: "disconnected", reason: "reconnect_failed" };
          if (nextDelay !== null) this.scheduleReconnect(nextDelay);
          this.publishConnectionHealth("close");
          if (nextDelay === null) await this.close();
        })
        .catch((err) =>
          logger.error("[%s] Reconnect cleanup failed: %s", this.sessionId, errorToString(err)),
        );
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private forwardReactions(reactions: MessageReaction[]): void {
    const fresh = reactions.filter(({ key, reaction }) => {
      const id = reaction.key?.id;
      if (!id || !key?.id) return Boolean(key?.id);
      const roomJid = reaction.key?.remoteJid || key.remoteJid;
      const room = roomJid ? jidNormalizedUser(roomJid) : "";
      const cacheKey = JSON.stringify([this.store.lidToPn.get(room) ?? room, key.id, id]);
      if (this.forwardedReactions.has(cacheKey)) return false;
      this.forwardedReactions.set(cacheKey, true);
      return true;
    });
    if (fresh.length) {
      void this.sendToWebhook({
        sessionId: this.sessionId,
        event: "messages.reaction",
        data: fresh,
      });
    }
  }

  private withoutReactionMessages(data: BaileysEventMap["messages.upsert"]) {
    const messages: WAMessage[] = [];
    const reactions: MessageReaction[] = [];
    const encryptedIds = new Set<string>();
    for (const message of data.messages) {
      const content = reactionContent(message);
      if (!content) messages.push(message);
      else if (content.encReactionMessage && message.key.id) encryptedIds.add(message.key.id);
      else {
        const reaction = reactionFromMessage(message);
        if (reaction) reactions.push(reaction);
      }
    }
    // Baileys can fold a decrypted native event into the target upsert. Use
    // the carrier ID to distinguish a new reaction from a history snapshot.
    if (encryptedIds.size) {
      for (const message of messages) {
        for (const reaction of message.reactions ?? []) {
          if (reaction.key?.id && encryptedIds.has(reaction.key.id)) {
            reactions.push({ key: message.key, reaction });
          }
        }
      }
    }
    this.forwardReactions(reactions);
    return { ...data, messages };
  }

  private async handleMessagesUpsert(upsert: BaileysEventMap["messages.upsert"]) {
    const receivedAt = Date.now();
    const data = this.withoutReactionMessages(upsert);
    if (!data.messages.length) return;
    const routing = resolveRoutingConfig(this.options.routing);
    this.observeHandoverInbound(data.messages);
    this.observeManualReplies(
      data.messages,
      routing.humanIdleMs,
      data.type === "notify" && this.handoverTimer !== null,
    );
    // A notification webhook can finish after the hold expires. Do not turn
    // an inbound message received during the hold into a delayed reply.
    const heldAtReceipt = new Map<WAMessage, string>();
    for (const message of data.messages) {
      if (message.key.fromMe) continue;
      const reason = this.humanHoldReason(message, routing.humanIdleMs);
      if (reason) heldAtReceipt.set(message, reason);
    }

    // Auto-read incoming messages if enabled (like WA Web read-receipts toggle)
    const shouldAutoRead = this.options.autoReadMessages ?? config.simulation.autoReadMessages;
    if (shouldAutoRead) {
      const incomingKeys = data.messages
        .filter((m) => !m.key.fromMe && m.key.remoteJid)
        .map((m) => m.key);
      if (incomingKeys.length > 0) {
        try {
          // Humanize: simulate a natural "opened chat" delay before marking read
          // (unless AUTO_READ_DELAY_ENABLED=false → read instantly, legacy).
          const arDelay = config.simulation.autoReadDelayEnabled;
          const arLo = config.simulation.autoReadDelayMinMs;
          const arHi = config.simulation.autoReadDelayMaxMs;
          if (arDelay && arHi > 0 && arHi >= arLo) {
            const waitMs = Math.floor(Math.random() * (arHi - arLo) + arLo);
            logger.debug(
              "[%s] Auto-read delay %dms before marking %d read",
              this.sessionId,
              waitMs,
              incomingKeys.length,
            );
            await delay(waitMs);
          }
          await this.readMessages(incomingKeys);
          logger.debug(
            "[%s] Auto-read %d incoming message(s)",
            this.sessionId,
            incomingKeys.length,
          );
        } catch (err) {
          logger.error("[%s] Auto-read failed: %s", this.sessionId, errorToString(err));
        }
      }
    }

    const payload: WebhookPayload = {
      sessionId: this.sessionId,
      event: "messages.upsert",
      data,
      // Responder-chain context: tells external systems that the AI (or the
      // static rules) own replies, so they do not answer a second time.
      routing: (() => {
        const aiCfg = resolveAiConfig(this.options.ai);
        const routingCfg = resolveRoutingConfig(this.options.routing);
        const staticCfg = resolveAutoReplyConfig(this.options.autoReply);
        return {
          aiEnabled: aiCfg.enabled,
          aiMode: aiCfg.mode,
          window: `${routingCfg.aiWindowStart}-${routingCfg.aiWindowEnd}`,
          timezone: routingCfg.timezone,
          staticRole: staticCfg.role ?? "both",
        };
      })(),
    };

    if (this.options.webhookUrl || config.webhook.url) {
      const contacts = await this.webhookContacts(data.messages);
      if (contacts.length) payload.extra = { contacts };
    }

    // Download media if configured
    const includeMedia = this.options.includeMedia ?? config.media.includeBase64;
    if (includeMedia) {
      try {
        const media = await downloadMediaFromMessages(data.messages);
        if (media) {
          payload.extra = { ...payload.extra, media };
        }
      } catch (error) {
        logger.error("[%s] Media download error: %s", this.sessionId, errorToString(error));
      }
    }

    const webhookResult = await this.sendToWebhook(payload);

    // Auto-reply logic
    await this.handleAutoReply(data, webhookResult === "failed", heldAtReceipt, receivedAt);
  }

  /** Keep the delivery address intact and only expose numbers backed by a PN JID. */
  private async webhookContacts(messages: WAMessage[]) {
    const directLid = /^\d+(?::\d+)?@lid$/;
    const phoneJid = /^(\d+)(?::\d+)?@s\.whatsapp\.net$/;
    const unresolved = new Map<string, Array<{ phoneNumber: string | null }>>();
    const contacts = [];
    for (const { key } of messages) {
      const jid = key.remoteJid;
      if (!jid || !key.id || key.fromMe || !(phoneJid.test(jid) || directLid.test(jid))) continue;
      const pn = this.store.canonicalRoomJid(jid, key.remoteJidAlt);
      const contact = { messageId: key.id, jid, phoneNumber: phoneJid.exec(pn)?.[1] ?? null };
      contacts.push(contact);
      if (!contact.phoneNumber && directLid.test(jid)) {
        const lid = jidNormalizedUser(jid);
        const room = unresolved.get(lid);
        if (room) room.push(contact);
        else unresolved.set(lid, [contact]);
      }
    }

    if (unresolved.size) {
      try {
        const pairs = await this.socket?.signalRepository?.lidMapping.getPNsForLIDs([
          ...unresolved.keys(),
        ]);
        for (const { lid, pn } of pairs ?? []) {
          const phone = phoneJid.exec(pn)?.[1];
          if (!phone) continue;
          for (const contact of unresolved.get(lid) ?? []) contact.phoneNumber = phone;
        }
      } catch (err) {
        // An unavailable key store must not suppress delivery of the message.
        logger.debug(
          "[%s] Webhook contact mapping unavailable: %s",
          this.sessionId,
          errorToString(err),
        );
      }
    }
    return contacts;
  }

  /**
   * Handles auto-reply logic based on session or global configuration.
   *
   * Route selection:
   *   1. AI driver — when enabled for this number, the configured AI window is
   *      active in the configured timezone, and no human replied recently in
   *      this conversation.
   *   2. Otherwise the legacy static auto-reply rules (unchanged).
   */
  private async handleAutoReply(
    data: BaileysEventMap["messages.upsert"],
    webhookFailed: boolean,
    heldAtReceipt: ReadonlyMap<WAMessage, string>,
    receivedAt: number,
  ) {
    const autoReply = resolveAutoReplyConfig(this.options.autoReply);
    const ai = resolveAiConfig(this.options.ai);

    // Only reply to incoming messages from others.
    const otpFilter = resolveOtpFilter(this.options.ai?.otpFilter);
    const groupReply = resolveGroupReply(this.options.groupReply);
    const groupContext = {
      // A group member may mention either identity, so both must be known.
      selfJids: [this.user?.id, (this.user as { lid?: string } | null)?.lid].filter(
        (jid): jid is string => typeof jid === "string" && jid.length > 0,
      ),
      aliasOf: (identity: string) => {
        const pn = this.store.lidToPn.get(identity);
        const lid = this.store.pnToLid.get(identity);
        return [pn, lid].filter((value): value is string => Boolean(value));
      },
    };
    const messages = data.messages
      .filter((m) => !m.key.fromMe && m.key.remoteJid && !shouldIgnoreJid(m.key.remoteJid))
      // Notices from WhatsApp itself (security, account changes, revokes) are
      // system messages, not conversations: never answer them.
      .filter((m) => !isSystemMessage(m))
      .filter((m) => {
        const remoteJid = m.key.remoteJid;
        // Direct chats are unaffected: this policy is group-only.
        if (!remoteJid || !remoteJid.endsWith("@g.us")) return true;
        const decision = shouldReplyToGroupMessage(m, groupReply, groupContext);
        if (!decision.reply) {
          logger.debug(
            "[%s] Group auto-reply skipped for %s (group_reply:%s)",
            this.sessionId,
            remoteJid,
            decision.reason,
          );
        }
        return decision.reply;
      })
      .filter((m) => {
        const match = matchOtpFilter(
          {
            remoteJid: m.key.remoteJid,
            participant: m.key.participant,
            text: extractMessageText(m),
          },
          otpFilter,
        );
        if (match.ignored) {
          // Webhook delivery and local storage already happened before this
          // handler; only automatic responses are suppressed.
          const filterDetail =
            match.reason === "smart"
              ? `smart score=${match.score ?? 0}`
              : (match.reason ?? "matched");
          logger.debug(
            "[%s] Auto-reply skipped for %s (otp_filter:%s)",
            this.sessionId,
            m.key.remoteJid,
            filterDetail,
          );
        }
        return !match.ignored;
      });
    if (messages.length === 0) return;
    if (!autoReply.enabled && !ai.enabled) return;

    await this.recordGroupDigest(data.messages);
    await this.recordMemory(messages);

    const replyable = this.routeAutomaticReplies(messages, heldAtReceipt, receivedAt);
    if (!autoReply.enabled || replyable.length === 0) return;

    const policy = resolveAutoReplyPolicy(autoReply);
    const inWindow = staticWindowMatches(autoReply);
    // Two independent chances to answer: the AI is unavailable (primary), or
    // delivery failed (fallback). Webhook failure is reported here, AI failure
    // arrives later through onFailure().
    const primaryEligible = primaryStaticAllowed(policy, inWindow);
    const webhookEligible = webhookFailed && fallbackStaticAllowed(policy, inWindow);
    if (!primaryEligible && !webhookEligible) return;

    // Groups are answered by the AI only; static never speaks there.
    const staticMessages = replyable.filter((m) =>
      isStaticReplyAllowed(m.key.remoteJid, {
        fallbackToStatic: groupReply.fallbackToStatic,
      }),
    );
    if (staticMessages.length === 0) {
      logger.debug(
        "[%s] Static auto-reply skipped: group messages are AI-only (fallbackToStatic disabled)",
        this.sessionId,
      );
      return;
    }

    for (const m of staticMessages) {
      try {
        const remoteJid = m.key.remoteJid;
        if (!remoteJid) continue;

        const cooldownKey = `${this.sessionId}:cooldown:${remoteJid}`;
        const burstKey = `${this.sessionId}:burst:${remoteJid}:${m.key.id || "unknown"}`;
        if (autoReplyCooldownCache.has(cooldownKey) || autoReplyBurstCache.has(burstKey)) {
          logger.debug(
            "[%s] Skipping auto-reply to %s due to cooldown/dedupe",
            this.sessionId,
            remoteJid,
          );
          continue;
        }

        autoReplyBurstCache.set(burstKey, true);
        autoReplyCooldownCache.set(cooldownKey, true);

        await this.humanizeReadStep(m);

        if (!(await this.sendAutomaticReply(remoteJid, autoReply.message, m, receivedAt))) {
          autoReplyBurstCache.del(burstKey);
          autoReplyCooldownCache.del(cooldownKey);
          continue;
        }
        logger.info("[%s] Sent auto-reply to %s", this.sessionId, remoteJid);
        recordDecision({
          sessionId: this.sessionId,
          conversationId: remoteJid,
          route: "static",
          reason: autoReply.type,
        });
      } catch (err) {
        logger.error("[%s] Failed to send auto-reply: %s", this.sessionId, errorToString(err));
      }
    }
  }

  private routeAutomaticReplies(
    messages: WAMessage[],
    heldAtReceipt: ReadonlyMap<WAMessage, string>,
    receivedAt: number,
  ): WAMessage[] {
    const rooms = new Map<string, WAMessage[]>();
    for (const message of messages) {
      const jid = message.key.remoteJid;
      if (!jid) continue;
      const hold =
        heldAtReceipt.get(message) ?? this.humanHoldReason(message, undefined, receivedAt);
      if (hold) {
        recordDecision({
          sessionId: this.sessionId,
          conversationId: jid,
          route: "human",
          reason: hold,
        });
        continue;
      }
      const batch = rooms.get(jid);
      if (batch) batch.push(message);
      else rooms.set(jid, [message]);
    }
    const staticCandidates: WAMessage[] = [];
    for (const batch of rooms.values()) {
      if (!this.enqueueForAi(batch)) staticCandidates.push(...batch);
    }
    return staticCandidates;
  }

  private humanHoldReason(
    message: WAMessage,
    recoverIdleMs?: number,
    receivedAt = Date.now(),
  ): string | undefined {
    const jids = this.messageRoomJids(message);
    const { active, resolvedAt } = this.handoverFor(jids);
    const sentAt = toNumber(message.messageTimestamp ?? 0) * 1_000;
    // WhatsApp reports whole seconds. Do not guess whether a message stamped
    // in the resolution second was sent before or after the handover closed.
    if (
      active ||
      (resolvedAt > 0 && (resolvedAt >= receivedAt || (sentAt > 0 && sentAt <= resolvedAt)))
    ) {
      return "human_handover";
    }
    if (jids.some((jid) => this.takeoverUntil(jid))) return "manual_takeover";
    if (jids.some((jid) => this.humanOwnedUntil(jid))) return "human_active";
    // Recover a recent phone/Web reply from history after restarting.
    if (recoverIdleMs !== undefined) {
      const rooms = new Set(jids.flatMap((jid) => this.takeoverRoomJids(jid)));
      const lastHumanAt = Math.max(
        0,
        ...[...rooms].map((jid) => this.lastHumanActivityAt(jid, recoverIdleMs, resolvedAt)),
      );
      if (lastHumanAt) {
        this.pauseAutomation(jids, lastHumanAt + recoverIdleMs, "human_active");
        return "human_active";
      }
    }
  }

  /**
   * Route inbound texts into the AI router.
   * Returns true when the AI path owns this event (queued or paused), so the
   * static fallback rules do not also run.
   */
  private enqueueForAi(messages: WAMessage[]): boolean {
    const last = messages[messages.length - 1];
    const remoteJid = last?.key.remoteJid;
    if (!last || !remoteJid) return false;

    const guard = config.ai.guard;
    const parts = messages.map((message) => {
      const text = extractMessageText(message);
      const media = extractMediaInfo(message);
      // A media-only message still has usable context. This prevents the
      // static fallback from answering image/video/document messages that have
      // no caption.
      const descriptor = media ? mediaDescriptor(media) : "";
      return {
        content: [text, descriptor].filter(Boolean).join("\n"),
        media,
        message,
      };
    });
    const texts = parts
      .map((part) => part.content)
      .filter((text): text is string => Boolean(text))
      .map((text) => sanitizeUserText(text, guard.maxInputChars))
      .filter(Boolean);
    if (texts.length === 0) return false;

    // Already muted: ignore silently until it expires. Nothing is queued, so
    // no stale backlog is answered afterwards — a new message resumes.
    if (this.aiRouter.isMuted(remoteJid)) {
      logger.debug("[%s] Ignoring %s during mute", this.sessionId, remoteJid);
      return true;
    }

    // Prompt-injection tripwire: refuse obvious override attempts and escalate
    // repeated ones into a mute.
    if (guard.enabled) {
      const verdict = scanUserText(texts.join("\n"));
      if (verdict.score >= guard.blockScore) {
        recordDecision({
          sessionId: this.sessionId,
          conversationId: remoteJid,
          route: "blocked",
          reason: verdict.reasons.join(","),
        });
        const strikes = (this.guardStrikes.get(remoteJid) ?? 0) + 1;
        this.guardStrikes.set(remoteJid, strikes);
        logger.warn(
          "[%s] Blocked suspicious message from %s (score %d, strike %d): %s",
          this.sessionId,
          remoteJid,
          verdict.score,
          strikes,
          verdict.reasons.join(","),
        );
        if (strikes >= guard.maxStrikes) {
          this.aiRouter.mute(remoteJid, Date.now() + guard.muteMs);
          this.guardStrikes.delete(remoteJid);
          recordDecision({
            sessionId: this.sessionId,
            conversationId: remoteJid,
            route: "muted",
            reason: `strikes=${strikes}`,
          });
        }
        return true;
      }
      // A clean message resets the counter.
      this.guardStrikes.delete(remoteJid);
    }

    if (!this.isAiEligible()) {
      recordDecision({
        sessionId: this.sessionId,
        conversationId: remoteJid,
        route: "paused",
        reason: this.aiIneligibleReason(),
      });
      return false;
    }

    void this.humanizeReadStep(last);
    const imageMessages = parts
      .filter((part) => part.media?.kind === "image")
      .map((part) => part.message);
    this.aiRouter.enqueue(remoteJid, texts, last, imageMessages);
    return true;
  }

  /** True when the AI may answer right now (enabled, mode, window, configured). */
  private isAiEligible(): boolean {
    const ai = resolveAiConfig(this.options.ai);
    if (!ai.enabled || !ai.model) return false;
    if (ai.driver === "openai" && !ai.apiKey) return false;
    if (ai.driver === "webhook" && !ai.agentUrl) return false;
    if (ai.mode === "off") return false;
    // "always" = full handling around the clock; human replies still pause it.
    if (ai.mode === "always") return true;
    return isAiWindowActive(resolveRoutingConfig(this.options.routing));
  }

  /** Why the AI is not answering right now (metrics only, never user facing). */
  private aiIneligibleReason(): string {
    const ai = resolveAiConfig(this.options.ai);
    if (!ai.enabled) return "disabled";
    if (ai.mode === "off") return "mode_off";
    if (ai.driver === "openai" && !ai.apiKey) return "missing_api_key";
    if (ai.driver === "webhook" && !ai.agentUrl) return "missing_agent_url";
    if (!ai.model) return "missing_model";
    return "outside_window";
  }

  /**
   * Execute the built-in AI send tool. Scope, allowlist and the hourly bucket
   * are enforced here, not by the model. Text only; the originating chat is
   * always allowed and can be used as the default target.
   */
  private async runAiSendTool(
    input: { receiver?: string; text: string },
    conversationId: string,
    config: ResolvedSendMessageConfig,
  ): Promise<ToolExecution> {
    if (!config.enabled) {
      return { ok: false, content: "Tool error: send_whatsapp_message is disabled" };
    }
    if (input.text.length > 4000) {
      return { ok: false, content: "Tool error: text exceeds 4000 characters" };
    }

    const currentChat = conversationId.trim();
    const target = input.receiver?.trim() || currentChat;
    if (!target) {
      return { ok: false, content: "Tool error: receiver is required" };
    }
    if (
      config.scope === "allowlist" &&
      target !== currentChat &&
      !isReceiverAllowed(target, config.allowlist)
    ) {
      return {
        ok: false,
        content: "Tool error: receiver is not in the allowed list",
      };
    }

    // Only a request that passed scope validation consumes the hourly budget.
    let bucket = aiSendWindows.get(this.sessionId);
    if (!bucket) {
      bucket = [];
      aiSendWindows.set(this.sessionId, bucket);
    }
    if (!consumeSendQuota(bucket, config.maxPerHour)) {
      return {
        ok: false,
        content: "Tool error: hourly send limit reached; tell the customer to try again later",
      };
    }

    try {
      const startedAt = Date.now();
      this.assertAutomationAllowed(currentChat);
      const jid = await this.resolveAiToolRecipient(target, currentChat);
      const sent = await this.sendAutomaticMessage(
        jid,
        { text: input.text },
        {
          conversationId: currentChat,
          startedAt,
        },
      );
      return {
        ok: true,
        content: JSON.stringify({
          ok: true,
          to: jid,
          messageId: sent?.key?.id ?? null,
        }),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "send failed";
      logger.warn("[%s] AI send tool failed: %s", this.sessionId, message);
      return { ok: false, content: `Tool error: ${message}` };
    }
  }

  private async resolveAiToolRecipient(target: string, conversationId: string): Promise<string> {
    // Preserve the group policy and registration check of unified sending.
    const isGroup = target.endsWith("@g.us");
    const isLid = target.endsWith("@lid");
    const jid = isGroup || isLid ? target : formatPhone(target);
    this.assertAutomationAllowed(conversationId, jid);
    if (isLid) return jid;
    if (!this.isConnected) throw new BaileysNotConnectedError();
    if (isGroup) {
      if (!config.messaging.allowGroupSend) throw new Error("Group messages are disabled");
      const allowed = config.messaging.allowedGroupJids;
      if (allowed.length && !allowed.includes(jid) && !allowed.includes(jid.slice(0, -5))) {
        throw new Error("Group is not in ALLOWED_GROUP_JIDS");
      }
    } else if (!(await this.isOnWhatsApp(jid))) {
      throw new Error("The receiver number is not registered on WhatsApp");
    }
    return jid;
  }

  /** Download at most two current-batch images for an opt-in vision request. */
  private async downloadVisionImages(
    media: WAMessage[],
  ): Promise<Array<{ mime: string; data: string }>> {
    const images: Array<{ mime: string; data: string }> = [];
    for (const message of media.slice(-2)) {
      const image = await downloadImageForVision(message);
      if (image) images.push(image);
    }
    return images;
  }

  private async generateCurrentAiReply(input: AiReplyInput): Promise<RouterGeneration> {
    const jid = input.conversationId;
    const suppressed: RouterGeneration = { ok: true, text: null };
    const stopped = Promise.withResolvers<RouterGeneration>();
    const stop = () => stopped.resolve(suppressed);
    this.activeAiTurns.set(jid, stop);
    const isCurrent = () => this.activeAiTurns.get(jid) === stop;
    // Presence starts when the debounced batch begins generation, never at enqueue.
    let generating = true;
    const canSignal = () =>
      generating && isCurrent() && !this.humanOwnedUntil(jid) && !this.handoverFor([jid]).active;
    const driver = this.options.ai?.driver ?? config.ai.driver;
    const typing = driver === "openai" ? this.signalAiWorking(jid, canSignal) : undefined;
    try {
      // Stop waiting for a superseded provider request and clear its indicator.
      const result = await Promise.race([this.generateAiReply(input, isCurrent), stopped.promise])
        .finally(async () => {
          generating = false;
          if (typing && (await typing)) {
            await this.sendPresenceUpdate("paused", jid).catch(() => undefined);
          }
        });
      return isCurrent() ? result : suppressed;
    } finally {
      if (isCurrent()) this.activeAiTurns.delete(jid);
    }
  }

  private async signalAiWorking(jid: string, isCurrent: () => boolean): Promise<boolean> {
    if (!(this.options.simulateTyping ?? config.simulation.typingBeforeSend) || !isCurrent()) {
      return false;
    }
    try {
      if (this.options.autoMarkOnline ?? config.simulation.autoMarkOnline) {
        await this.sendPresenceUpdate("available", jid);
        const hz = config.humanize;
        const gap = distributedDelay(
          hz.delayDistribution,
          hz.presenceStartMinMs,
          hz.presenceStartMaxMs,
        );
        if (gap > 0 && isCurrent()) await delay(gap);
      }
      if (!isCurrent()) return false;
      await this.safeSocket().presenceSubscribe(jid);
      if (!isCurrent()) return false;
      await this.sendPresenceUpdate("composing", jid, { internalTyping: true });
      return true;
    } catch (error) {
      logger.debug("[%s] AI typing signal skipped: %s", this.sessionId, errorToString(error));
      return false;
    }
  }

  /** Generate a reply, or dispatch the event when the webhook driver is used. */
  private async generateAiReply(
    input: AiReplyInput,
    isCurrent: () => boolean,
  ): Promise<RouterGeneration> {
    const canContinue = () =>
      isCurrent() &&
      !this.handoverFor([input.conversationId]).active &&
      !this.humanOwnedUntil(input.conversationId);
    if (!canContinue()) return { ok: true, text: null };
    const ai = resolveAiConfig(this.options.ai);
    const startedAt = Date.now();

    if (ai.driver === "webhook") {
      const result = await deliverWebhookOnce(
        ai.agentUrl,
        {
          event: "message.inbound",
          sessionId: this.sessionId,
          conversationId: input.conversationId,
          texts: input.texts,
          timestamp: Date.now(),
          // Agent deliveries use a separate, session-scoped credential.
          reply: { endpoint: `/agent/${this.sessionId}/reply` },
          humanOwned: this.humanOwnedUntil(input.conversationId) > Date.now(),
          humanOwnedUntil: this.humanOwnedUntil(input.conversationId) || null,
        },
        config.ai.agentWebhookSecret,
        ai.timeoutMs,
        undefined,
        true,
      );
      if (!result.ok) {
        recordDecision({
          sessionId: this.sessionId,
          conversationId: input.conversationId,
          route: "failed",
          reason: result.error ?? `HTTP ${result.status}`,
        });
        return { ok: false, error: result.error ?? `HTTP ${result.status}` };
      }
      recordDecision({
        sessionId: this.sessionId,
        conversationId: input.conversationId,
        route: "ai",
        reason: "webhook_dispatched",
      });
      return { ok: true, text: null };
    }

    const routingCfg = resolveRoutingConfig(this.options.routing);
    const isGroup = input.conversationId.endsWith("@g.us");
    const memoryScope = this.memoryScopeFor(input.conversationId, input.participant);
    // Seeding a group from its history would mix every member; only direct
    // chats rebuild from stored messages.
    if (memoryScope && !isGroup) void this.seedMemoryIfEmpty(memoryScope, ai);
    const memoryBlock = memoryScope
      ? await buildMemoryBlock({
          sessionId: this.sessionId,
          conversationId: input.conversationId,
          participantId: memoryScope.participantId,
          isGroup,
        })
      : "";
    const images = ai.vision.enabled ? await this.downloadVisionImages(input.media ?? []) : [];
    const linkContext = await collectLinkContext(input.texts);
    if (!canContinue()) return { ok: true, text: null };
    const result = await generateAgentReply({
      sessionId: this.sessionId,
      conversationId: input.conversationId,
      texts: input.texts,
      memoryBlock,
      history: this.buildHistory(input.conversationId, input.texts),
      ai,
      timezone: routingCfg.timezone,
      sendMessage: async (message) => {
        if (!canContinue()) return { ok: false, content: "Human takeover superseded this reply" };
        return this.runAiSendTool(message, input.conversationId, ai.sendMessage);
      },
      images,
      linkContext,
    });
    if (!canContinue()) return { ok: true, text: null };
    const latencyMs = Date.now() - startedAt;
    if (!result.ok) {
      recordDecision({
        sessionId: this.sessionId,
        conversationId: input.conversationId,
        route: "failed",
        reason: result.error,
      });
      return { ok: false, error: result.error };
    }
    recordUsage(result.usage, latencyMs, this.sessionId);
    recordDecision({
      sessionId: this.sessionId,
      conversationId: input.conversationId,
      route: "ai",
      latencyMs,
      tools: result.toolsUsed,
    });
    logger.info(
      "[%s] AI reply to %s (tools: %s)",
      this.sessionId,
      input.conversationId,
      result.toolsUsed.length > 0 ? result.toolsUsed.join(",") : "none",
    );

    // Memory is recorded in `deliverAiReply` after transport delivery so only
    // bubbles that actually reached the customer enter long-term memory.
    return { ok: true, text: result.text };
  }

  /**
   * Memory scope for a conversation. A group needs a participant: memory is
   * per person so one member's facts never leak into another's reply.
   */
  private memoryScopeFor(conversationId: string, participant?: string): MemoryScope | null {
    if (!config.aiMemory.enabled) return null;
    if (!conversationId.endsWith("@g.us")) return { kind: "dm", conversationId };
    if (this.options.groupMemory?.enabled !== true) return null;
    if (!participant) return null;
    return { kind: "group-participant", conversationId, participantId: participant };
  }

  /** Group digests are periodic by design: they wait for the group to go quiet. */
  private startDigestSweep(): void {
    if (this.digestTimer) return;
    if (this.options.groupMemory?.enabled !== true) return;
    if (this.options.groupMemory?.digest !== true) return;

    this.digestTimer = setInterval(
      () => {
        const ai = resolveAiConfig(this.options.ai);
        if (!ai.enabled) return;
        const memory = this.options.groupMemory;
        void sweepGroupDigests(
          this.sessionId,
          ai,
          {
            idleMs: memory?.digestIdleMs,
            minMessages: memory?.digestMinMessages,
            maxPerDay: memory?.digestMaxPerDay,
            model: ai.memory.model || undefined,
            canGenerate: (jid) => !this.handoverFor([jid]).active,
          },
          Date.now(),
        ).catch(() => undefined);
      },
      5 * 60 * 1000,
    );
    this.digestTimer.unref?.();
  }

  private sweepHandovers(): void {
    const hours = resolveRoutingConfig(this.options.routing).handoverAutoResumeHours;
    if (!this.isConnected || !hours) return;
    try {
      for (const entry of readChatRoomWork(this.sessionId).handovers) {
        if (entry.status !== "handling") continue;
        const active = this.handoverFor([entry.jid]).active;
        if (!active) continue;
        const { autoResumeAt } = handoverDeadlines(active, hours);
        if (autoResumeAt && autoResumeAt <= Date.now())
          this.resolveHandover(entry.jid, active.requestedAt);
      }
    } catch (error) {
      logger.warn("[%s] Handover sweep skipped: %s", this.sessionId, errorToString(error));
    }
  }

  private stopHandoverSweep(): void {
    if (this.handoverTimer) clearInterval(this.handoverTimer);
    this.handoverTimer = null;
  }

  private stopDigestSweep(): void {
    if (this.digestTimer) clearInterval(this.digestTimer);
    this.digestTimer = null;
  }

  /** True when the group digest is enabled for this session. */
  private digestEnabled(): boolean {
    return (
      config.aiMemory.enabled &&
      this.options.groupMemory?.enabled === true &&
      this.options.groupMemory?.digest === true
    );
  }

  /**
   * Log every group message for the digest, including member-to-member chatter
   * and the account's own replies. Runs before the addressing gate on purpose:
   * the digest summarises the whole group, not just the messages sent to us.
   */
  private async recordGroupDigest(messages: WAMessage[]): Promise<void> {
    if (!this.digestEnabled()) return;

    const now = Date.now();
    for (const [index, message] of messages.entries()) {
      const remoteJid = message.key.remoteJid ?? "";
      if (!remoteJid.endsWith("@g.us")) continue;
      if (shouldIgnoreJid(remoteJid)) continue;
      const text = extractMessageText(message);
      if (!text) continue;

      await appendMessage(
        this.sessionId,
        { kind: "group-digest", conversationId: remoteJid },
        {
          id: message.key.id ?? `${now}-${index}`,
          role: message.key.fromMe ? "assistant" : "user",
          participant: message.key.participant ?? undefined,
          text,
          ts: now + index,
        },
      ).catch(() => undefined);
    }
  }

  /**
   * A chat that reappears after deletion has history but no memory. Build one
   * summary from what is stored, once, so the agent does not start from zero.
   */
  private async seedMemoryIfEmpty(scope: MemoryScope, ai: ResolvedAiConfig): Promise<void> {
    try {
      const history = this.store
        .loadMessages(scope.conversationId, 50)
        .map((message) => ({
          id: message.key.id ?? "",
          role: (message.key.fromMe ? "assistant" : "user") as "user" | "assistant",
          text: extractMessageText(message) ?? "",
          ts: toNumber(message.messageTimestamp || 0) * 1000,
        }))
        .filter((entry) => entry.text.length > 0);
      if (history.length === 0) return;
      await seedFromHistory(this.sessionId, scope, ai, history, ai.memory.model || undefined);
    } catch (error) {
      logger.debug("[%s] memory seed skipped: %s", this.sessionId, errorToString(error));
    }
  }

  /** Append accepted inbound texts once per event, before the AI runs. */
  private async recordMemory(messages: WAMessage[]): Promise<void> {
    const now = Date.now();
    for (const [index, message] of messages.entries()) {
      const text = extractMessageText(message);
      if (!text) continue;
      const scope = this.memoryScopeFor(
        message.key.remoteJid ?? "",
        message.key.participant ?? undefined,
      );
      if (!scope) continue;
      await appendMessage(this.sessionId, scope, {
        id: message.key.id ?? `${now}-${index}`,
        role: "user",
        text,
        ts: now + index,
      }).catch(() => undefined);
    }
  }

  /** Recent history, excluding the texts that are being answered now. */
  private buildHistory(
    conversationId: string,
    currentTexts: string[],
  ): Array<{ role: "user" | "assistant"; content: string }> {
    const pending = [...currentTexts];
    const entries: HistoryEntry[] = this.store
      .loadMessages(conversationId, 50)
      .map((m) => ({
        text: extractMessageText(m) ?? "",
        fromMe: Boolean(m.key.fromMe),
        timestamp: toNumber(m.messageTimestamp || 0) * 1000,
        turnId: m.key.id ? this.aiBubbleTurnByMessageId.get(m.key.id) : undefined,
      }))
      .filter((entry) => entry.text.length > 0);

    // Drop the trailing inbound entries that belong to the current batch.
    for (let index = entries.length - 1; index >= 0 && pending.length > 0; index -= 1) {
      const entry = entries[index];
      if (entry && !entry.fromMe && entry.text === pending[pending.length - 1]) {
        entries.splice(index, 1);
        pending.pop();
      }
    }

    return selectHistory(entries, config.aiHistory);
  }

  private manualReplyAt(message: WAMessage): number {
    const { fromMe, id, remoteJid } = message.key;
    if (!fromMe || !id || !remoteJid || shouldIgnoreJid(remoteJid)) return 0;
    if (this.apiSentAt.has(id) || isSystemMessage(message) || !isRealMessage(message)) return 0;
    return Math.min(Date.now(), toNumber(message.messageTimestamp ?? 0) * 1_000);
  }

  private observeHandoverInbound(messages: WAMessage[]): void {
    for (const message of messages) {
      const { fromMe, remoteJid } = message.key;
      if (
        fromMe ||
        !remoteJid ||
        shouldIgnoreJid(remoteJid) ||
        isSystemMessage(message) ||
        !isRealMessage(message)
      )
        continue;
      // Captions, replies containing other content, and unknown types still count.
      const content = message.message;
      const text = content?.conversation ?? content?.extendedTextMessage?.text;
      if (
        text &&
        Object.keys(content ?? {}).every(
          (key) =>
            key === "conversation" || key === "extendedTextMessage" || key === "messageContextInfo",
        ) &&
        isHandoverClosingText(text)
      )
        continue;
      const at = Math.min(
        Date.now(),
        toNumber(message.messageTimestamp ?? 0) * 1_000 || Date.now(),
      );
      this.noteHandoverActivity(this.messageRoomJids(message), at, "inbound", 999);
    }
  }

  /** Phone/Web sends arrive as fromMe upserts; pause immediately, not on the next inbound. */
  private observeManualReplies(messages: WAMessage[], humanIdleMs: number, live: boolean): void {
    const now = Date.now();
    for (const message of messages) {
      const sentAt = this.manualReplyAt(message);
      if (sentAt && sentAt + humanIdleMs > now) {
        const rooms = this.messageRoomJids(message);
        if (sentAt <= this.handoverFor(rooms).resolvedAt) continue;
        this.pauseAutomation(rooms, sentAt + humanIdleMs, "human_active");
        // Offline/history upserts can include older API sends after a restart.
        // Only live operator replies can make a handover eligible to auto-resolve.
        if (live) this.noteHandoverActivity(rooms, sentAt, "human_reply");
      }
    }
  }

  private lastHumanActivityAt(jid: string, humanIdleMs: number, resolvedAt: number): number {
    const cutoff = Math.max(Date.now() - humanIdleMs, resolvedAt);
    for (const message of this.store.loadMessages(jid, 20)) {
      const sentAt = this.manualReplyAt(message);
      if (sentAt > cutoff) return sentAt;
    }
    return 0;
  }

  private messageRoomJids(message: WAMessage): string[] {
    return [message.key.remoteJid, message.key.remoteJidAlt].filter((jid): jid is string =>
      Boolean(jid),
    );
  }

  private abortActiveDelivery(jids: string[]): void {
    const seen = new Set<AbortController>();
    for (const jid of new Set(jids.flatMap((entry) => this.takeoverRoomJids(entry)))) {
      const controllers = this.activeDeliveryAborts.get(jid);
      if (!controllers) continue;
      for (const controller of controllers) {
        if (seen.has(controller)) continue;
        seen.add(controller);
        controller.abort();
      }
    }
  }

  private pauseAutomation(jids: string[], until: number, reason: string): void {
    this.abortActiveDelivery(jids);
    for (const jid of new Set(jids.flatMap((jid) => this.takeoverRoomJids(jid)))) {
      // Expiry or an early release must not revive a superseded model result.
      this.activeAiTurns.get(jid)?.();
      this.activeAiTurns.delete(jid);
      this.aiRouter.pause(jid, until, reason);
      this.aiRouter.dropPending(jid);
    }
  }

  /**
   * A human answered from the dashboard: hold the AI for the routing idle
   * window and drop anything already queued. Dashboard replies arrive through
   * the API, so `lastHumanActivityAt()` deliberately ignores them and the pause
   * has to be set here instead.
   */
  pauseForHumanActivity(conversationId: string, replyStartedAt = Date.now()): number {
    const routing = resolveRoutingConfig(this.options.routing);
    const until = Date.now() + routing.humanIdleMs;
    if (replyStartedAt < this.handoverFor([conversationId]).resolvedAt)
      return this.humanOwnedUntil(conversationId);
    this.pauseAutomation([conversationId], until, "human_active");
    this.noteHandoverActivity([conversationId], replyStartedAt, "human_reply");
    return this.humanOwnedUntil(conversationId);
  }

  /** Raw and normalized IDs plus the store's known alias for this room. */
  private takeoverRoomJids(jid: string): string[] {
    const normalized = jidNormalizedUser(jid) || jid;
    const alias = this.store.lidToPn.get(normalized) || this.store.pnToLid.get(normalized);
    return [...new Set(alias ? [jid, normalized, alias] : [jid, normalized])];
  }

  private handoverFor(rooms: string[]) {
    return chatHandoverStatus(
      this.sessionId,
      rooms.flatMap((jid) => this.takeoverRoomJids(jid)),
    );
  }

  private noteHandoverActivity(
    rooms: string[],
    at: number,
    kind: Parameters<typeof noteChatHandoverActivity>[3],
    precisionMs = 0,
  ): void {
    try {
      noteChatHandoverActivity(
        this.sessionId,
        rooms.flatMap((jid) => this.takeoverRoomJids(jid)),
        at,
        kind,
        precisionMs,
      );
    } catch (error) {
      // The operator already acted. Keep the handover open if the update fails.
      logger.warn("[%s] Could not update handover: %s", this.sessionId, errorToString(error));
    }
  }

  claimHandover(jid: string, requestedAt: number): boolean {
    if (this.handoverFor([jid]).active?.requestedAt !== requestedAt) return false;
    noteChatHandoverActivity(this.sessionId, this.takeoverRoomJids(jid), Date.now(), "claim");
    return true;
  }

  resolveHandover(jid: string, requestedAt: number): boolean {
    const aliases = this.takeoverRoomJids(jid);
    if (!resolveChatHandover(this.sessionId, aliases, requestedAt)) return false;
    for (const alias of aliases) this.aiRouter.dropPending(alias);
    this.clearManualTakeover(jid);
    return true;
  }

  /** Claim a conversation for a human until `until`, and silence automation. */
  setManualTakeover(conversationId: string, until: number, by: string): number {
    const entry = setTakeover(this.sessionId, conversationId, until, by);
    this.pauseAutomation([conversationId], entry.until, "manual_takeover");
    this.noteHandoverActivity([conversationId], entry.at, "claim");
    return entry.until;
  }

  /** Hand the conversation back to the AI. */
  clearManualTakeover(conversationId: string): boolean {
    let removed = false;
    for (const jid of this.takeoverRoomJids(conversationId)) {
      if (clearTakeover(this.sessionId, jid)) removed = true;
      this.aiRouter.resume(jid);
    }
    return removed;
  }

  /** Active manual takeover deadline, or 0. */
  takeoverUntil(conversationId: string): number {
    return Math.max(
      ...this.takeoverRoomJids(conversationId).map((jid) => getTakeoverUntil(this.sessionId, jid)),
    );
  }

  /**
   * When a human owns this conversation, by whichever gate came last. The
   * webhook agent path uses this to refuse a reply that would talk over staff.
   */
  humanOwnedUntil(conversationId: string): number {
    return Math.max(
      this.takeoverUntil(conversationId),
      ...this.takeoverRoomJids(conversationId).map((jid) => this.aiRouter.pausedUntilFor(jid)),
    );
  }

  /** Persist the hold before acknowledging handoff. The timer is a reminder only. */
  requestHandover(conversationId: string, remindMs?: number) {
    const jid = this.store.canonicalRoomJid(conversationId);
    if (!isChatRoomJid(jid)) throw new Error("Invalid chat room");
    const duration = remindMs ?? resolveRoutingConfig(this.options.routing).handoffPauseMs;
    const now = Date.now();
    const handover = requestChatHandover(
      this.sessionId,
      jid,
      this.takeoverRoomJids(conversationId),
      now,
      now + Math.max(60_000, duration),
    );
    this.pauseAutomation([conversationId], 0, "human_handover");
    return handover;
  }

  /** Remember an API-sent message id so it is not mistaken for human activity. */
  private rememberApiSent(id: string | null | undefined) {
    if (!id) return;
    const key = String(id);
    this.apiSentAt.set(key, Date.now());
    if (this.apiSentAt.size <= 200) return;

    // Age out by clock. The old 500-entry FIFO dropped ids of answers we had
    // sent ourselves, which then looked like human takeover to the next scan.
    const cutoff = Date.now() - 6 * 60 * 60 * 1000;
    for (const [sentId, at] of this.apiSentAt) {
      if (at < cutoff) this.apiSentAt.delete(sentId);
    }
    while (this.apiSentAt.size > 2000) {
      const oldest = this.apiSentAt.keys().next().value;
      if (!oldest) break;
      this.apiSentAt.delete(oldest);
    }
  }

  /**
   * Humanized read-before-reply, for 1-on-1 chats only (not groups).
   * Waits a natural "reading" gap then marks the message as read, so an
   * auto-reply does not fire instantly with no prior read receipt.
   * No-op unless the feature is enabled via config.
   */
  private async humanizeReadStep(m: WAMessage) {
    const remoteJid = m.key.remoteJid;
    if (!remoteJid || remoteJid.endsWith("@g.us")) return;

    const humanize = resolveHumanizeOptions(m);
    if (!humanize) return;

    try {
      const sock = this.safeSocket();
      await humanizeReadBeforeReply(humanize, {
        markRead: () => sock.readMessages([m.key]),
        setPresence: async () => {},
      });
    } catch (err) {
      logger.debug("[%s] Humanize read step skipped: %s", this.sessionId, errorToString(err));
    }
  }

  private async handleMessagesUpdate(data: BaileysEventMap["messages.update"]) {
    const enriched = data.map(({ key, update }) => ({
      key,
      update: {
        ...update,
        status: update.status ? WAMessageStatus[update.status] : undefined,
      },
    }));
    this.sendToWebhook({ sessionId: this.sessionId, event: "messages.update", data: enriched });
  }

  private async handleMessageReceiptUpdate(data: BaileysEventMap["message-receipt.update"]) {
    // Emit to dashboard event bus (for SSE monitor) so frontend can update message status
    eventBus.emit("baileys-event", {
      sessionId: this.sessionId,
      event: "message-receipt.update",
      data,
      timestamp: Date.now(),
    });

    this.sendToWebhook({ sessionId: this.sessionId, event: "message-receipt.update", data });
  }

  // ──────────────────────────────────────
  // Public API Methods
  // ──────────────────────────────────────

  private safeSocket() {
    if (this.recoveryPending || !this.socket) throw new BaileysNotConnectedError();
    return this.socket;
  }

  assertAutomationAllowed(...jids: string[]): void {
    if (this.handoverFor(jids).active) throw new HumanTakeoverError(null);
    const until = Math.max(...jids.map((jid) => this.humanOwnedUntil(jid)));
    if (until > Date.now()) throw new HumanTakeoverError(until);
  }

  async sendAutomaticMessage(
    receiver: string,
    message: AnyMessageContent,
    options?: {
      quoted?: WAMessage;
      conversationId?: string;
      startedAt?: number;
      simulateTyping?: boolean;
      canSend?: () => boolean;
      signal?: AbortSignal;
    },
  ) {
    return this.sendMessage(receiver, message, {
      quoted: options?.quoted,
      simulateTyping: options?.simulateTyping,
      automaticFor: options?.conversationId ?? receiver,
      automaticStartedAt: options?.startedAt ?? Date.now(),
      canSendAutomatically: options?.canSend,
      automaticSignal: options?.signal,
    });
  }

  private async sendAutomaticReplyResult(
    receiver: string,
    text: string,
    quoted: WAMessage,
    startedAt?: number,
    options?: {
      quote?: boolean;
      simulateTyping?: boolean;
      canSend?: () => boolean;
      signal?: AbortSignal;
    },
  ): Promise<WAMessage | null> {
    try {
      const sent = await this.sendAutomaticMessage(
        receiver,
        { text },
        {
          quoted: options?.quote === false ? undefined : quoted,
          conversationId: quoted.key.remoteJidAlt ?? undefined,
          startedAt,
          simulateTyping: options?.simulateTyping,
          canSend: options?.canSend,
          signal: options?.signal,
        },
      );
      return sent ?? null;
    } catch (error) {
      if (error instanceof HumanTakeoverError || error instanceof AutomaticReplyCancelledError)
        return null;
      throw error;
    }
  }

  private async sendAutomaticReply(
    receiver: string,
    text: string,
    quoted: WAMessage,
    startedAt?: number,
    options?: { quote?: boolean; simulateTyping?: boolean },
  ) {
    return Boolean(await this.sendAutomaticReplyResult(receiver, text, quoted, startedAt, options));
  }

  /**
   * Deliver an AI reply as 1..N humanized bubbles with:
   * - a locked split plan per turn (stable dedup even with randomization),
   * - mid-delivery cancellation on follow-up queued messages, takeover, or disconnect,
   * - no automatic replay after uncertain transport failures,
   * - memory recording strictly limited to bubbles accepted by the transport.
   */
  private async deliverAiReply(
    conversationId: string,
    text: string,
    lastMessage: WAMessage,
    rng?: () => number,
  ): Promise<void> {
    const ai = resolveAiConfig(this.options.ai);
    const isGroup = conversationId.endsWith("@g.us");
    const msgId = lastMessage.key.id || "";
    const planKey = msgId ? `ai_auto_${conversationId}_${msgId}` : null;

    let plan = planKey ? this.bubbleTurnPlans.get(planKey) : undefined;
    if (plan) {
      if (plan.closed || Array.from(plan.parts.values()).includes("uncertain")) {
        return;
      }
    } else {
      const bubbles = splitReplyIntoBubbles(text, ai.multiBubble, { isGroup, rng });
      if (bubbles.length === 0) return;
      plan = {
        turnId: msgId || `turn_${Date.now()}_${randomUUID()}`,
        bubbles,
        parts: new Map(),
        closed: false,
      };
      if (planKey) this.bubbleTurnPlans.set(planKey, plan);
    }

    const startedAt = Date.now();
    const checkJids = Array.from(
      new Set(
        lastMessage.key.remoteJidAlt
          ? [conversationId, lastMessage.key.remoteJidAlt, ...this.takeoverRoomJids(conversationId)]
          : [conversationId, ...this.takeoverRoomJids(conversationId)],
      ),
    );
    const shouldSimulateTyping = this.options.simulateTyping ?? config.simulation.typingBeforeSend;

    const abort = new AbortController();
    const deliverySocket = this.socket;
    const canContinueBubble = (): boolean => {
      if (abort.signal.aborted || !this.isConnected || this.socket !== deliverySocket) return false;
      if (checkJids.some((jid) => this.aiRouter.isPaused(jid) || this.aiRouter.hasPending(jid))) {
        return false;
      }
      try {
        this.assertAutomationAllowed(...checkJids);
      } catch (error) {
        if (error instanceof HumanTakeoverError) return false;
        throw error;
      }
      const { resolvedAt } = this.handoverFor(checkJids);
      if (resolvedAt && resolvedAt >= startedAt) return false;
      return true;
    };

    for (const jid of checkJids) {
      let set = this.activeDeliveryAborts.get(jid);
      if (!set) {
        set = new Set();
        this.activeDeliveryAborts.set(jid, set);
      }
      set.add(abort);
    }

    const deliveredBubbles: string[] = [];
    let remainingDelayBudgetMs = ai.multiBubble.maxTotalDelayMs;

    try {
      for (let i = 0; i < plan.bubbles.length; i += 1) {
        const partState = plan.parts.get(i);
        if (partState === "uncertain") {
          plan.closed = true;
          break;
        }
        if (partState === "sent") continue;

        if (!canContinueBubble()) {
          plan.closed = true;
          logger.debug(
            "[%s] Stopping multi-bubble reply to %s before part %d/%d: follow-up, takeover, or disconnect",
            this.sessionId,
            conversationId,
            i + 1,
            plan.bubbles.length,
          );
          break;
        }

        if (i > 0) {
          const drawnMs = distributedDelay(
            config.humanize.delayDistribution,
            ai.multiBubble.delayMinMs,
            ai.multiBubble.delayMaxMs,
          );
          const waitMs = Math.max(0, Math.min(Math.round(drawnMs), remainingDelayBudgetMs));
          remainingDelayBudgetMs -= waitMs;

          if (waitMs > 0) {
            if (shouldSimulateTyping) {
              try {
                await this.sendPresenceUpdate("composing", conversationId, {
                  internalTyping: true,
                });
                await sleepWithSignal(waitMs, undefined, { signal: abort.signal }).catch(
                  () => undefined,
                );
              } catch (err) {
                logger.debug(
                  "[%s] Multi-bubble typing indicator skipped: %s",
                  this.sessionId,
                  errorToString(err),
                );
              } finally {
                await this.sendPresenceUpdate("paused", conversationId).catch(() => undefined);
              }
            } else {
              await sleepWithSignal(waitMs, undefined, { signal: abort.signal }).catch(
                () => undefined,
              );
            }
          }

          if (!canContinueBubble()) {
            plan.closed = true;
            logger.debug(
              "[%s] Stopping multi-bubble reply to %s after delay before part %d/%d: follow-up, takeover, or disconnect",
              this.sessionId,
              conversationId,
              i + 1,
              plan.bubbles.length,
            );
            break;
          }
        }

        let sentMsg: WAMessage | null;
        try {
          sentMsg = await this.sendAutomaticReplyResult(
            conversationId,
            plan.bubbles[i],
            lastMessage,
            startedAt,
            {
              canSend: canContinueBubble,
              signal: abort.signal,
              quote: i === 0,
              simulateTyping: i === 0 ? undefined : false,
            },
          );
        } catch (error) {
          plan.parts.set(i, "uncertain");
          plan.closed = true;
          throw error;
        }

        if (!sentMsg) {
          plan.closed = true;
          logger.debug(
            "[%s] Stopping multi-bubble reply to %s at part %d/%d: cancelled or no message returned",
            this.sessionId,
            conversationId,
            i + 1,
            plan.bubbles.length,
          );
          break;
        }

        plan.parts.set(i, "sent");
        deliveredBubbles.push(plan.bubbles[i]);
        if (sentMsg.key?.id) {
          this.aiBubbleTurnByMessageId.set(sentMsg.key.id, plan.turnId);
        }
      }
    } finally {
      for (const jid of checkJids) {
        const set = this.activeDeliveryAborts.get(jid);
        if (!set) continue;
        set.delete(abort);
        if (set.size === 0) this.activeDeliveryAborts.delete(jid);
      }

      if (
        plan.bubbles.length > 0 &&
        plan.bubbles.every((_, idx) => plan.parts.get(idx) === "sent")
      ) {
        plan.closed = true;
      }

      if (deliveredBubbles.length > 0) {
        const deliveredText = stripBubbleMarkers(deliveredBubbles.join("\n\n"));
        const memoryScope = this.memoryScopeFor(
          conversationId,
          lastMessage.key.participant ?? undefined,
        );
        if (memoryScope && deliveredText) {
          await appendMessage(this.sessionId, memoryScope, {
            id: `${Date.now()}-assistant`,
            role: "assistant",
            text: deliveredText,
            ts: Date.now(),
          }).catch(() => undefined);
          observeConversation(this.sessionId, memoryScope, ai, ai.memory.model || undefined);
        }
      }
    }
  }

  async sendMessage(
    receiver: string,
    message: AnyMessageContent,
    options?: {
      quoted?: WAMessage;
      simulateTyping?: boolean;
      /** The caller records the pause and staff activity separately. */
      pauseReplies?: false;
      automaticFor?: string;
      automaticStartedAt?: number;
      canSendAutomatically?: () => boolean;
      automaticSignal?: AbortSignal;
    },
  ) {
    const checkAutomaticSend = () => {
      if (!options?.automaticFor) return;
      if (options.canSendAutomatically?.() === false) throw new AutomaticReplyCancelledError();
      this.assertAutomationAllowed(options.automaticFor, receiver);
      if (options.automaticStartedAt === undefined) return;
      const { resolvedAt } = this.handoverFor([options.automaticFor, receiver]);
      if (resolvedAt && resolvedAt >= options.automaticStartedAt)
        throw new HumanTakeoverError(null);
    };
    const waitAutomatic = async (ms: number): Promise<void> => {
      if (ms <= 0) return;
      const signal = options?.automaticSignal;
      if (!signal) {
        await delay(ms);
        return;
      }
      if (signal.aborted) return;
      await sleepWithSignal(ms, undefined, { signal }).catch(() => undefined);
    };
    checkAutomaticSend();
    const shouldSimulateTyping =
      options?.simulateTyping ?? this.options.simulateTyping ?? config.simulation.typingBeforeSend;
    const hz = config.humanize;

    if (shouldSimulateTyping) {
      try {
        // Humanize: random "thinking" gap before typing starts (only when enabled)
        const thinkMin = hz.thinkMinMs > 0 ? hz.thinkMinMs : 0;
        const thinkMax = hz.thinkMaxMs >= thinkMin ? hz.thinkMaxMs : thinkMin;
        if (thinkMin > 0) {
          const thinkMs = Math.floor(Math.random() * (thinkMax - thinkMin) + thinkMin);
          logger.debug("[%s] Humanize think gap %dms → %s", this.sessionId, thinkMs, receiver);
          await waitAutomatic(thinkMs);
          checkAutomaticSend();
        }

        // Typing duration: proportional to reply length when enabled, otherwise
        // the legacy fixed random range.
        const msgText =
          typeof (message as { text?: string }).text === "string"
            ? ((message as { text?: string }).text as string)
            : "";
        const msgLen = msgText.length;
        let delayMs: number;
        if (hz.typingProportional && msgLen > 0) {
          const base = 600;
          // Random typing speed: a constant rate is its own pattern, and the
          // previous fixed clamp capped every long reply at the short-message
          // range, which made the proportional mode pointless.
          const cps = Math.max(1, randomDelay(hz.typingCpsMin, hz.typingCpsMax));
          const typed = (msgLen / cps) * 1000;
          // The ceiling varies per message too: a fixed one would truncate every
          // long reply to the same duration.
          const cap = randomDelay(hz.typingCapMinMs, hz.typingCapMaxMs);
          delayMs = Math.min(Math.max(base + typed, 800), cap);
        } else {
          delayMs = Math.floor(
            Math.random() *
              (config.simulation.typingDelayMaxMs - config.simulation.typingDelayMinMs) +
              config.simulation.typingDelayMinMs,
          );
        }

        // Humanize presence dedupe: skip re-sending composing/paused to the SAME
        // chat if we toggled recently (avoids rapid bubble flicker).
        // 0 = always send (legacy).
        const dedupeMs = hz.presenceDedupeMs;
        const lastComposing = this.lastComposingAt.get(receiver) || 0;
        const withinDedupe = dedupeMs > 0 && Date.now() - lastComposing < dedupeMs;

        if (!withinDedupe) {
          // Mark as "available" first (like opening WA Web)
          if (this.options.autoMarkOnline ?? config.simulation.autoMarkOnline) {
            await this.sendPresenceUpdate("available", receiver);
            // Humans show "online" a beat before the typing bubble appears.
            const startGap = distributedDelay(
              hz.delayDistribution,
              hz.presenceStartMinMs,
              hz.presenceStartMaxMs,
            );
            if (startGap > 0) {
              await waitAutomatic(startGap);
              checkAutomaticSend();
            }
          }
          // Subscribe to presence & send "composing" indicator
          await this.safeSocket().presenceSubscribe(receiver);
          checkAutomaticSend();
          await this.sendPresenceUpdate("composing", receiver, { internalTyping: true });

          logger.debug("[%s] Simulating typing for %dms to %s", this.sessionId, delayMs, receiver);
          await waitAutomatic(delayMs);

          // Clear composing indicator
          await this.sendPresenceUpdate("paused", receiver);
          this.lastComposingAt.set(receiver, Date.now());
          checkAutomaticSend();
        } else {
          // Still wait a plausible typing duration, but no bubble re-toggle.
          logger.debug(
            "[%s] Presence dedupe active — typing %dms without bubble to %s",
            this.sessionId,
            delayMs,
            receiver,
          );
          await waitAutomatic(delayMs);
          checkAutomaticSend();
        }
      } catch (err) {
        if (err instanceof HumanTakeoverError || err instanceof AutomaticReplyCancelledError) {
          throw err;
        }
        logger.warn(
          "[%s] Typing simulation error (non-fatal): %s",
          this.sessionId,
          errorToString(err),
        );
      }
    }

    // Humanize: global pacing — random min/max gap between ANY outbound actions
    // within a session (across chats) to avoid bursts. 0/0 = off (legacy).
    const paceMin = hz.globalPacingMinMs;
    const paceMax = hz.globalPacingMaxMs;
    if (paceMin > 0 && paceMax >= paceMin) {
      const paceMs = Math.floor(Math.random() * (paceMax - paceMin) + paceMin);
      logger.debug("[%s] Global pacing gap %dms", this.sessionId, paceMs);
      await waitAutomatic(paceMs);
    }

    // Typing and pacing both await. Re-check immediately before handing off
    // to Baileys; operator and transactional sends have no automation scope.
    checkAutomaticSend();
    const sendStartedAt = Date.now();
    try {
      const socket = this.safeSocket();
      // Baileys can emit the outgoing upsert before the send promise settles.
      const messageId = generateMessageIDV2(this.user?.id);
      this.rememberApiSent(messageId);
      // null disables the transport's implicit network preview for text.
      const content = "text" in message ? { ...message, linkPreview: null } : message;
      const sent = await socket.sendMessage(receiver, content, {
        quoted: options?.quoted,
        messageId,
      });
      recordSendSample(Date.now() - sendStartedAt, true);
      this.rememberApiSent(sent?.key?.id);
      if (sent && !options?.automaticFor && options?.pauseReplies !== false && !("react" in message)) {
        this.pauseRepliesAfterSend(receiver, sent);
      }
      return sent;
    } catch (error) {
      recordSendSample(Date.now() - sendStartedAt, false);
      if (errorToString(error).toLowerCase().includes("timeout")) recordSendTimeout();
      throw error;
    }
  }

  private pauseRepliesAfterSend(receiver: string, sent: WAMessage): void {
    const jid = jidNormalizedUser(receiver);
    if (!isChatRoomJid(jid)) return;
    const { humanIdleMs } = resolveRoutingConfig(this.options.routing);
    if (humanIdleMs <= 0) return;
    // Transactional sends silence gateway replies without claiming a staff handover.
    this.pauseAutomation(
      [jid, ...this.messageRoomJids(sent)],
      Date.now() + humanIdleMs,
      "human_active",
    );
  }

  async sendMessageWithDelay(receiver: string, message: AnyMessageContent, delayMs = 1000) {
    await delay(delayMs);
    return this.safeSocket().sendMessage(receiver, message);
  }

  async sendPresenceUpdate(type: WAPresence, toJid?: string, options?: { internalTyping?: boolean }) {
    const socket = this.safeSocket();
    if (!socket.authState.creds.me) return;
    if (type === "available") {
      this.presenceActivity++;
      this.armPresenceOffline(socket);
      await socket.sendPresenceUpdate("available");
      return;
    }
    if (type === "unavailable") {
      const activity = ++this.presenceActivity;
      const activeRooms = [...this.typingLeases.keys()];
      this.resetPresence();
      await Promise.allSettled(activeRooms.map((jid) => socket.sendPresenceUpdate("paused", jid)));
      if (this.socket === socket && this.presenceActivity === activity) await socket.sendPresenceUpdate("unavailable");
      return;
    }
    if (!toJid) throw new Error("A chat JID is required for chat presence");
    const jid = jidNormalizedUser(toJid);
    if (!jid) throw new Error("Invalid chat JID for presence");
    if (type === "paused") {
      const lease = this.typingLeases.get(jid);
      await socket.sendPresenceUpdate("paused", jid);
      if (lease && this.socket === socket) await this.finishTypingLease(socket, jid, lease);
      return;
    }
    this.presenceActivity++;
    const durationMs = options?.internalTyping ? 90_000 : randomDelay(12_000, 18_000);
    if (!this.trackTyping(socket, jid, durationMs)) return;
    if (this.presenceOnline) this.armPresenceOffline(socket);
    await socket.sendPresenceUpdate(type, jid);
  }

  private trackTyping(socket: ReturnType<typeof makeWASocket>, jid: string, durationMs: number): boolean {
    const previous = this.typingLeases.get(jid);
    // Do not start a new indicator if it cannot be tracked or cleared.
    if (!previous && this.typingLeases.size >= 256) return false;
    if (previous) clearTimeout(previous);
    const lease = setTimeout(async () => {
      if (this.socket !== socket || this.typingLeases.get(jid) !== lease) return;
      await socket.sendPresenceUpdate("paused", jid).catch(() => {});
      await this.finishTypingLease(socket, jid, lease);
    }, durationMs);
    lease.unref();
    this.typingLeases.set(jid, lease);
    return true;
  }

  private async finishTypingLease(socket: ReturnType<typeof makeWASocket>, jid: string, lease: ReturnType<typeof setTimeout>) {
    if (this.socket !== socket || this.typingLeases.get(jid) !== lease) return;
    clearTimeout(lease);
    this.typingLeases.delete(jid);
    await this.goOfflineIfIdle(socket);
  }

  private armPresenceOffline(socket: ReturnType<typeof makeWASocket>) {
    if (this.presenceOfflineTimer) clearTimeout(this.presenceOfflineTimer);
    this.presenceOnline = true;
    this.presenceOfflineDue = false;
    const hz = config.humanize;
    const offlineIn = distributedDelay(hz.delayDistribution, hz.presenceOfflineMinMs, hz.presenceOfflineMaxMs);
    const idleIn = hz.presenceIdleMaxMs > 0
      ? distributedDelay(hz.delayDistribution, hz.presenceIdleMinMs, hz.presenceIdleMaxMs)
      : Infinity;
    this.presenceOfflineTimer = setTimeout(() => {
      this.presenceOfflineTimer = null;
      this.presenceOfflineDue = true;
      void this.goOfflineIfIdle(socket);
    }, Math.min(offlineIn, idleIn));
    this.presenceOfflineTimer.unref();
  }

  private async goOfflineIfIdle(socket: ReturnType<typeof makeWASocket>) {
    if (this.socket !== socket || !this.presenceOfflineDue || this.typingLeases.size) return;
    this.presenceOnline = false;
    this.presenceOfflineDue = false;
    if (socket.authState.creds.me) await socket.sendPresenceUpdate("unavailable").catch(() => {});
  }

  private resetPresence() {
    if (this.presenceOfflineTimer) clearTimeout(this.presenceOfflineTimer);
    this.presenceOfflineTimer = null;
    this.presenceOnline = false;
    this.presenceOfflineDue = false;
    for (const lease of this.typingLeases.values()) clearTimeout(lease);
    this.typingLeases.clear();
  }

  async readMessages(keys: proto.IMessageKey[]) {
    return this.safeSocket().readMessages(keys);
  }

  async deleteMessage(jid: string, key: proto.IMessageKey & { id: string }) {
    return this.safeSocket().sendMessage(jid, { delete: key });
  }

  async editMessage(jid: string, key: proto.IMessageKey, messageContent: AnyMessageContent) {
    const content = "text" in messageContent ? { ...messageContent, linkPreview: null } : messageContent;
    return this.safeSocket().sendMessage(jid, { ...content, edit: key } as AnyMessageContent);
  }

  async chatModify(mod: ChatModification, jid: string) {
    return this.safeSocket().chatModify(mod, jid);
  }

  async fetchMessageHistory(
    count: number,
    oldestMsgKey: proto.IMessageKey,
    oldestMsgTimestamp: number,
  ) {
    return this.safeSocket().fetchMessageHistory(count, oldestMsgKey, oldestMsgTimestamp);
  }

  async sendReceipts(keys: proto.IMessageKey[], type: MessageReceiptType) {
    return this.safeSocket().sendReceipts(keys, type);
  }

  async onWhatsApp(...jids: string[]) {
    return this.safeSocket().onWhatsApp(...jids);
  }

  async isOnWhatsApp(jid: string): Promise<boolean> {
    try {
      const results = await this.safeSocket().onWhatsApp(jid);
      return results?.[0]?.exists ?? false;
    } catch {
      return false;
    }
  }

  /**
   * Batch WhatsApp-registration check (fewer usync queries to WA than 1-by-1).
   * Chunks into safe batches (Baileys caps onWhatsApp per call), and on any
   * error falls back to checking the remaining jids individually so a single
   * failure never aborts a broadcast. Returns a Set of registered jids.
   */
  async checkOnWhatsAppBatch(jids: string[]): Promise<Set<string>> {
    const registered = new Set<string>();
    const CHUNK = 50;
    for (let i = 0; i < jids.length; i += CHUNK) {
      const chunk = jids.slice(i, i + CHUNK);
      try {
        const results = await this.safeSocket().onWhatsApp(...chunk);
        for (const r of results ?? []) {
          if (r?.exists && r.jid) registered.add(r.jid);
        }
      } catch (err) {
        logger.warn(
          "[%s] Batch WA-check failed (%d jids), falling back 1-by-1: %s",
          this.sessionId,
          chunk.length,
          errorToString(err),
        );
        for (const jid of chunk) {
          const ok = await this.isOnWhatsApp(jid);
          if (ok) registered.add(jid);
        }
      }
    }
    return registered;
  }

  async profilePictureUrl(jid: string, type?: "preview" | "image") {
    return this.safeSocket().profilePictureUrl(jid, type);
  }

  async updateProfilePicture(jid: string, image: { url: string } | Buffer) {
    return this.safeSocket().updateProfilePicture(jid, image);
  }

  async updateProfileStatus(status: string) {
    return this.safeSocket().updateProfileStatus(status);
  }

  async updateProfileName(name: string) {
    return this.safeSocket().updateProfileName(name);
  }

  async fetchStatus(jid: string) {
    return this.safeSocket().fetchStatus(jid);
  }

  async updateBlockStatus(jid: string, action: "block" | "unblock") {
    return this.safeSocket().updateBlockStatus(jid, action);
  }

  // Group operations
  async groupCreate(name: string, participants: string[]) {
    return this.safeSocket().groupCreate(name, participants);
  }

  async groupMetadata(jid: string) {
    return this.safeSocket().groupMetadata(jid);
  }

  async groupFetchAllParticipating() {
    return this.safeSocket().groupFetchAllParticipating();
  }

  async groupParticipantsUpdate(jid: string, participants: string[], action: ParticipantAction) {
    return this.safeSocket().groupParticipantsUpdate(jid, participants, action);
  }

  async groupUpdateSubject(jid: string, subject: string) {
    return this.safeSocket().groupUpdateSubject(jid, subject);
  }

  async groupUpdateDescription(jid: string, description?: string) {
    return this.safeSocket().groupUpdateDescription(jid, description);
  }

  async groupSettingUpdate(
    jid: string,
    setting: "announcement" | "not_announcement" | "locked" | "unlocked",
  ) {
    return this.safeSocket().groupSettingUpdate(jid, setting);
  }

  async groupLeave(jid: string) {
    return this.safeSocket().groupLeave(jid);
  }

  async groupInviteCode(jid: string) {
    return this.safeSocket().groupInviteCode(jid);
  }

  async groupRevokeInvite(jid: string) {
    return this.safeSocket().groupRevokeInvite(jid);
  }

  async groupAcceptInvite(code: string) {
    return this.safeSocket().groupAcceptInvite(code);
  }

  // Store access
  /**
   * Resolve legacy @lid rooms through Baileys' persisted LID mapping and merge
   * them into the canonical phone-number room. This closes the gap left by old
   * store files that contain both rooms but no mapping event yet.
   */
  async reconcileLidRooms(): Promise<void> {
    if (this.recoveryPending) return;
    const mapping = this.socket?.signalRepository?.lidMapping;
    if (!mapping) return;
    if (this.lidReconcileInFlight) return this.lidReconcileInFlight;

    const lids = new Set(
      [...this.store.chats.keys(), ...this.store.messages.keys()].filter(
        (jid) => jid.endsWith("@lid") && !this.lidResolved.has(jid),
      ),
    );
    if (lids.size === 0) return;

    const run = (async () => {
      for (const lid of lids) {
        try {
          const pn = await mapping.getPNForLID(lid);
          if (pn) {
            this.store.registerLidMapping(lid, pn);
            this.lidResolved.add(lid);
          }
        } catch (error) {
          logger.debug(
            "[%s] LID reconciliation failed for %s: %s",
            this.sessionId,
            lid,
            errorToString(error),
          );
        }
      }
    })();

    this.lidReconcileInFlight = run;
    try {
      await run;
    } finally {
      if (this.lidReconcileInFlight === run) this.lidReconcileInFlight = null;
    }
  }

  /** Conversations waiting in the AI debounce queue. */
  get aiPending(): number {
    return this.aiRouter.pendingCount();
  }

  getStore(): MemoryStore {
    return this.store;
  }

  // ──────────────────────────────────────
  // Lifecycle
  // ──────────────────────────────────────

  private close(): Promise<void> {
    this.closing ??= this.closeResources();
    return this.closing;
  }

  private async closeResources() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._nextRetryAt = null;
    this._qrCode = null;
    this._pairingCode = null;
    this.resetPresence();
    const socket = this.socket;
    this.socket = null;
    this._isConnected = false;
    this.reconnectCount = 0;
    this.stopDigestSweep();
    this.stopHandoverSweep();
    await socket?.destroy();
    // Disposing transport never removes persisted credentials. Drain writes before auth can be replaced.
    await Promise.allSettled(this.authWrites);
    await this.store.destroy();
    this.aiRouter.dispose();
    for (const controllers of this.activeDeliveryAborts.values()) {
      for (const controller of controllers) controller.abort();
    }
    this.activeDeliveryAborts.clear();
    for (const stop of this.activeAiTurns.values()) stop();
    this.activeAiTurns.clear();
    this.options.onConnectionClose?.();
  }

  async logout() {
    try {
      if (!this.recoveryPending) await this.socket?.logout();
    } catch (error) {
      logger.error("[%s] Logout error: %s", this.sessionId, errorToString(error));
    }
    await this.close();
  }

  async destroy() {
    await this.close();
  }

  /** Prevent any later close-event from recreating the store file. */
  markDeleted(): void {
    this.store.markDeleted();
  }

  // ──────────────────────────────────────
  // Webhook
  // ──────────────────────────────────────

  private async sendToWebhook(
    payload: WebhookPayload,
  ): Promise<"success" | "failed" | "skipped" | "disabled"> {
    const webhookUrl = this.options.webhookUrl || config.webhook.url;
    // Fallback order: per-session secret -> AUTH_GLOBAL_TOKEN (if enabled by env toggle).
    const webhookSecret =
      this.options.webhookSecret ||
      (config.webhook.allowGlobalTokenFallback ? config.auth.globalToken : "");
    const activeSecrets = this.options.webhookSecret
      ? activeWebhookSecrets(this.options)
      : { primary: webhookSecret };
    const primarySecret = activeSecrets.primary || webhookSecret;
    if (!webhookUrl) {
      return "disabled";
    }

    // SSRF guard (same policy as deliverWebhookOnce): non-http(s) schemes are
    // always rejected; internal/private targets only when WEBHOOK_BLOCK_INTERNAL.
    const targetError = validateWebhookTarget(webhookUrl);
    if (targetError) {
      addWebhookLog({
        sessionId: this.sessionId,
        event: payload.event,
        webhookUrl,
        status: "network-error",
        attempt: 0,
        error: targetError,
      });
      logger.warn("[%s] Webhook blocked: %s", this.sessionId, targetError);
      return "failed";
    }

    // Check allowed events
    const eventName = payload.event.toUpperCase().replace(/[.-]/g, "_");
    if (!config.webhook.allowedEvents.has("ALL") && !config.webhook.allowedEvents.has(eventName)) {
      addWebhookLog({
        sessionId: this.sessionId,
        event: payload.event,
        webhookUrl,
        status: "skipped",
        attempt: 0,
        error: `Event filtered by WEBHOOK_ALLOWED_EVENTS: ${eventName}`,
      });
      return "skipped";
    }

    // Optional session-level filtering configured from dashboard.
    if (Array.isArray(this.options.webhookEvents) && this.options.webhookEvents.length > 0) {
      const allow = this.options.webhookEvents.includes(payload.event);
      if (!allow) {
        addWebhookLog({
          sessionId: this.sessionId,
          event: payload.event,
          webhookUrl,
          status: "skipped",
          attempt: 0,
          error: `Event filtered by session webhook events: ${payload.event}`,
        });
        return "skipped";
      }
    }

    // Emit to dashboard event bus (for SSE monitor)
    eventBus.emit("baileys-event", {
      sessionId: payload.sessionId,
      event: payload.event,
      data: payload.data,
      timestamp: Date.now(),
    });

    if (logger.isLevelEnabled("debug")) {
      const sanitizedPayload = deepSanitizeObject(payload, { omitKeys: [...LOGGER_OMIT_KEYS] });
      logger.debug({ sessionId: this.sessionId, payload: sanitizedPayload }, "Webhook payload");
    }

    // Circuit breaker: skip delivery entirely while the endpoint is cooling
    // down after repeated failures (event is logged; NOT dead-lettered since
    // the failure is not permanent — it will resume once the circuit closes).
    if (!webhookCircuitBreaker.beforeSend(webhookUrl)) {
      addWebhookLog({
        sessionId: this.sessionId,
        event: payload.event,
        webhookUrl,
        status: "skipped",
        attempt: 0,
        error: "Delivery skipped: circuit breaker open for this webhook URL",
      });
      logger.warn(
        "[%s] Webhook circuit open for %s — delivery skipped",
        this.sessionId,
        webhookUrl,
      );
      return "skipped";
    }

    const origin = new URL(webhookUrl).origin;
    const delivery = await webhookQueue.deliver(origin, async () => {
      const { maxRetries, retryInterval, backoffFactor, retryableStatuses, retryHttp429 } =
        config.webhook.retryPolicy;
      const maxAttempts = Math.max(1, maxRetries);
      let attempt = 0;
      let currentDelay = retryInterval;
      let lastFailureReason = "";
      let nonRetryable = false;

      while (attempt < maxAttempts && !nonRetryable) {
        const startedAt = Date.now();
        const currentAttempt = attempt + 1;
        try {
          // Per-receiver-URL throttle (token bucket). Waits for a free slot
          // when the endpoint is being hit too fast; fails open after cap.
          const waitedMs = await webhookRateLimiter.waitForSlot(webhookUrl);
          if (waitedMs > 100) {
            logger.debug(
              "[%s] Webhook rate limiter: waited %dms for slot on %s",
              this.sessionId,
              waitedMs,
              webhookUrl,
            );
          }

          const response = await webhookQueue.request(origin, () =>
            postSignedWebhook(webhookUrl, payload, primarySecret, 30_000, activeSecrets.secondary),
          );

          if (response.status >= 300 && response.status < 400) {
            lastFailureReason = `HTTP ${response.status} redirect not followed`;
            nonRetryable = true;
            break;
          }

          if (response.ok) {
            logger.debug("[%s] Webhook delivered successfully", this.sessionId);
            webhookCircuitBreaker.recordSuccess(webhookUrl);
            addWebhookLog({
              sessionId: this.sessionId,
              event: payload.event,
              webhookUrl,
              status: "success",
              attempt: attempt + 1,
              httpStatus: response.status,
              latencyMs: Date.now() - startedAt,
            });
            return "success";
          }

          lastFailureReason = `HTTP ${response.status}`;

          // Smart retry: 4xx (except 408/425/429) is a client error that will
          // never succeed on retry — report once and give up immediately.
          const retryable = retryableStatuses.has(response.status);
          if (!retryable) {
            nonRetryable = true;
            logger.warn(
              "[%s] Webhook rejected with non-retryable status HTTP %d (no retry)",
              this.sessionId,
              response.status,
            );
          }

          addWebhookLog({
            sessionId: this.sessionId,
            event: payload.event,
            webhookUrl,
            status: "http-error",
            attempt: currentAttempt,
            httpStatus: response.status,
            latencyMs: Date.now() - startedAt,
            error: `HTTP ${response.status}`,
          });

          if (retryable && currentAttempt < maxAttempts) {
            logger.warn(
              "[%s] Webhook failed (HTTP %d), attempt %d/%d",
              this.sessionId,
              response.status,
              currentAttempt,
              maxAttempts,
            );

            // Respect Retry-After when present (429 / 503) instead of the
            // fixed backoff — the server tells us exactly when to retry.
            const retryAfterMs = retryHttp429 && (response.status === 429 || response.status === 503)
              ? parseRetryAfter(response.retryAfter)
              : undefined;
            if (retryAfterMs !== undefined && retryAfterMs > 60_000) {
              lastFailureReason = `HTTP ${response.status}: Retry-After exceeds the delivery retry budget`;
              nonRetryable = true;
            } else if (retryAfterMs !== undefined) {
              currentDelay = retryAfterMs;
              logger.warn(
                "[%s] Respecting Retry-After %dms before next attempt",
                this.sessionId,
                retryAfterMs,
              );
            } else {
              currentDelay *= backoffFactor;
            }
          }
        } catch (error) {
          if (error instanceof OutboundTargetError) nonRetryable = true;
          const reason = errorToString(error);
          addWebhookLog({
            sessionId: this.sessionId,
            event: payload.event,
            webhookUrl,
            status: "network-error",
            attempt: currentAttempt,
            latencyMs: Date.now() - startedAt,
            error: reason,
          });
          lastFailureReason = reason;
          if (currentAttempt < maxAttempts) {
            logger.warn(
              "[%s] Webhook error: %s, attempt %d/%d",
              this.sessionId,
              reason,
              currentAttempt,
              maxAttempts,
            );
          }
        }

        attempt++;
        if (attempt < maxAttempts && !nonRetryable) {
          const jitter = Math.floor(Math.random() * 1000);
          await asyncSleep(Math.min(60_000, currentDelay + jitter));
        }
      }

      logger.error(
        "[%s] Webhook failed after %d attempt(s) (last error: %s)%s",
        this.sessionId,
        attempt,
        lastFailureReason || "unknown",
        nonRetryable ? " [non-retryable]" : "",
      );

      // Circuit breaker: only genuine receiver failures (retryable 5xx /
      // network errors that exhausted the loop) count toward opening the
      // circuit — NOT 4xx client errors or a healthy 429 rate-limit signal.
      if (!nonRetryable) {
        webhookCircuitBreaker.recordFailure(webhookUrl);
      }

      // Keep permanently-failed deliveries in the dead-letter buffer so they
      // can be replayed once the receiver recovers (instead of silent loss).
      const dlEntry = addToDeadLetter({
        sessionId: this.sessionId,
        event: payload.event,
        webhookUrl,
        webhookSecret,
        payload,
        attempts: attempt,
        lastError: lastFailureReason || "unknown",
      });
      if (dlEntry) {
        logger.warn("[%s] Webhook delivery moved to dead-letter (%s)", this.sessionId, dlEntry.id);
      }
      return "failed";
    });
    if (delivery) return delivery;
    const reason = "Webhook queue capacity exceeded";
    addWebhookLog({ sessionId: this.sessionId, event: payload.event, webhookUrl, status: "network-error", attempt: 0, error: reason });
    addToDeadLetter({ sessionId: this.sessionId, event: payload.event, webhookUrl, webhookSecret, payload, attempts: 0, lastError: reason });
    return "failed";
  }
}

/**
 * One-shot webhook delivery used by dead-letter replay (and reuse in tests).
 * Builds the same auth/signature headers as sendToWebhook, honors the
 * per-URL rate limiter, and performs a single POST. No retries — the caller
 * owns retry/backoff policy.
 */

/**
 * Compress a webhook body with gzip when it exceeds WEBHOOK_GZIP_THRESHOLD.
 * Returns the body to send plus the header set (Content-Encoding + length
 * hints when compressed). Signature is computed over the UNCOMPRESSED JSON,
 * so receivers verify after decompressing.
 */
function maybeGzipBody(rawBody: string): { body: string | ArrayBuffer; contentEncoding?: string } {
  const threshold = config.webhook.gzipThreshold;
  if (threshold > 0 && Buffer.byteLength(rawBody) >= threshold) {
    // Zero-copy: hand fetch the underlying ArrayBuffer, not the Node Buffer
    // wrapper (Bun/undici BodyInit expects ArrayBuffer/Uint8Array<ArrayBuffer>).
    const buf = gzipSync(rawBody);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    return { body: ab, contentEncoding: "gzip" };
  }
  return { body: rawBody };
}

/**
 * Build the auth + signature headers for a webhook delivery.
 *
 * Header convention (single source of truth): the secret travels in BOTH
 * `x-webhook-secret` (legacy receivers built for this API) and
 * `Authorization: Bearer <secret>` (standard receivers / gateways), so
 * either kind of consumer can authenticate. When signatureMode != "off" the
 * body is additionally signed as `x-webhook-timestamp` +
 * `x-webhook-signature: sha256=<hmac>` over "<timestamp>.<body>" — with the
 * SAME secret, kept deliberately simple (shared-secret HMAC, not a separate
 * signing key; documented in README).
 *
 * Returns { headers, error } — error is set only when signatureMode is
 * "required" but no secret is available. Headers are still returned so the
 * caller can log/diagnose; callers must abort when error is present.
 */
export function buildWebhookHeaders(
  secret: string,
  rawBody: string,
  secondarySecret?: string,
  signingOnly = false,
): { headers: Record<string, string>; error?: string } {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    // Stable across retries of the same payload so receivers can deduplicate.
    "x-webhook-id": createHash("sha256").update(rawBody).digest("hex").slice(0, 32),
  };
  // Legacy static token. Set WEBHOOK_INCLUDE_TOKEN=false once the receiver
  // verifies the HMAC signature; the secret then never travels on the wire.
  const includeToken = !signingOnly && config.webhook.includeToken;
  if (secret && includeToken) {
    headers["x-webhook-secret"] = secret;
    headers.Authorization = `Bearer ${secret}`;
  }
  if (signingOnly || config.webhook.signatureMode !== "off") {
    if (!secret && config.webhook.signatureMode === "required") {
      return { headers, error: "Missing secret for required webhook signature mode" };
    }
    if (secret) {
      const timestamp = String(Date.now());
      const signature = createHmac("sha256", secret)
        .update(`${timestamp}.${rawBody}`)
        .digest("hex");
      headers["x-webhook-timestamp"] = timestamp;
      headers["x-webhook-signature"] = `sha256=${signature}`;
    }
  }
  // Rotation grace: the new secret is available immediately without making the
  // primary headers unknown to receivers that have not been updated yet.
  if (secondarySecret) {
    if (includeToken) headers["x-webhook-secret-new"] = secondarySecret;
    if (config.webhook.signatureMode !== "off") {
      const timestamp = String(Date.now());
      const signature = createHmac("sha256", secondarySecret)
        .update(`${timestamp}.${rawBody}`)
        .digest("hex");
      headers["x-webhook-timestamp-new"] = timestamp;
      headers["x-webhook-signature-new"] = `sha256=${signature}`;
    }
  }
  return { headers };
}

function postSignedWebhook(url: string, payload: unknown, secret: string, timeoutMs: number, secondarySecret?: string, signingOnly = false) {
  const rawBody = JSON.stringify(payload);
  const { headers, error } = buildWebhookHeaders(secret, rawBody, secondarySecret, signingOnly);
  if (error) throw new OutboundTargetError(error);
  const { body, contentEncoding } = maybeGzipBody(rawBody);
  if (contentEncoding) headers["Content-Encoding"] = contentEncoding;
  return postWebhook(url, headers, body, timeoutMs);
}

export async function deliverWebhookOnce(
  webhookUrl: string,
  payload: unknown,
  secret: string,
  timeoutMs = 30000,
  secondarySecret?: string,
  signingOnly = false,
): Promise<{ ok: boolean; status: number; error?: string }> {
  const invalid = validateWebhookTarget(webhookUrl);
  if (invalid) {
    return { ok: false, status: 0, error: invalid };
  }
  try {
    const origin = new URL(webhookUrl).origin;
    const response = await webhookQueue.deliver(origin, async () => {
      await webhookRateLimiter.waitForSlot(webhookUrl);
      return webhookQueue.request(origin, () =>
        postSignedWebhook(webhookUrl, payload, secret, timeoutMs, secondarySecret, signingOnly),
      );
    });
    if (!response) return { ok: false, status: 0, error: "Webhook queue capacity exceeded" };
    if (response.status >= 300 && response.status < 400) {
      return { ok: false, status: response.status, error: "Redirect not followed" };
    }
    return { ok: response.ok, status: response.status };
  } catch (error) {
    return { ok: false, status: 0, error: errorToString(error) };
  }
}
