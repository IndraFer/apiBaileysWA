import {
  deleteAuthState,
  getSavedSessionsWithMetadata,
  listKnownSessions,
  resetAuthForPairing,
  updateSessionMetadata,
  useAuthState,
} from "@/baileys/authState";
import { BaileysConnection, BaileysNotConnectedError } from "@/baileys/connection";
import { recoveryAccountOf } from "@/baileys/recoveryIdentity";
import { LRUCache } from "lru-cache";
import type { RecoveryPairingMethod, SessionHealth, SessionMetadata, SessionOptions } from "@/baileys/types";
import config from "@/config";
import logger from "@/lib/logger";
import { assertValidSessionId } from "@/lib/sessionId";
import { revokeApiKeysForSession } from "@/services/apiKeys";
import { deleteChatRoomWork } from "@/services/chatRoomWork";
import { errorToString } from "@/utils/validation";

export class SessionRecoveryError extends Error {
  constructor(readonly code: string, message: string, readonly status: 404 | 409 | 503 = 409) {
    super(message);
  }
}

/**
 * Manages all active WhatsApp sessions.
 */
class ConnectionManager {
  private connections = new Map<string, BaileysConnection>();
  private lifecycle = new Set<string>();
  private recentFailures = new LRUCache<string, SessionHealth>({ max: 4096 });
  private restoringStartupSessions = false;

  /** Guards restore against an old auth snapshot while a connection is starting. */
  isSessionActiveForRestore(sessionId: string): boolean {
    const folded = sessionId.toLowerCase();
    return this.restoringStartupSessions ||
      this.lifecycle.has(folded) ||
      [...this.connections.keys()].some((id) => id.toLowerCase() === folded);
  }

  /**
   * Reconnect all saved sessions on startup.
   */
  /**
   * Bring specific sessions online without a process restart. Existing
   * connections are closed first, so a replaced auth state is read fresh.
   */
  async loadSessions(ids: string[]): Promise<{ loaded: string[]; failed: string[] }> {
    const loaded: string[] = [];
    const failed: string[] = [];
    for (const id of ids) {
      try {
        if (this.isSessionActiveForRestore(id)) {
          failed.push(id);
          continue;
        }
        await this.reconnectSession(id);
        loaded.push(id);
      } catch (error) {
        logger.error("Failed to load imported session %s: %s", id, errorToString(error));
        failed.push(id);
      }
    }
    return { loaded, failed };
  }

  async reconnectSavedSessions(): Promise<void> {
    this.restoringStartupSessions = true;
    try {
      await this.connectSavedSessions();
    } finally {
      this.restoringStartupSessions = false;
    }
  }

  private async connectSavedSessions(): Promise<void> {
    const saved = await getSavedSessionsWithMetadata<SessionMetadata>();

    if (saved.length === 0) {
      logger.info("No saved sessions to reconnect");
      return;
    }

    logger.info(
      "Reconnecting %d saved sessions: %o",
      saved.length,
      saved.map((s) => s.id),
    );

    for (const { id, metadata } of saved) {
      let connection: BaileysConnection | undefined;
      try {
        // Every persisted field must be restored here: connect() rewrites the
        // metadata file from these options, so a missing field is lost on restart.
        connection = new BaileysConnection(id, {
          recoveryAccount: metadata?.recoveryAccount,
          ownerId: metadata?.ownerId,
          sessionName: metadata?.sessionName,
          clientName: metadata?.clientName,
          webhookUrl: metadata?.webhookUrl,
          webhookSecret: metadata?.webhookSecret,
          webhookSecretPrevious: metadata?.webhookSecretPrevious,
          webhookSecretPreviousExpiresAt: metadata?.webhookSecretPreviousExpiresAt,
          webhookEvents: metadata?.webhookEvents,
          includeMedia: metadata?.includeMedia,
          syncFullHistory: metadata?.syncFullHistory,
          autoReply: metadata?.autoReply,
          routing: metadata?.routing,
          ai: metadata?.ai,
          groupReply: metadata?.groupReply,
          groupMemory: metadata?.groupMemory,
          autoReadMessages: metadata?.autoReadMessages,
          autoMarkOnline: metadata?.autoMarkOnline,
          rejectCalls: metadata?.rejectCalls,
          isReconnect: true,
          onConnectionClose: () => {
            if (connection) this.recordClosedSession(id, connection);
          },
        });

        this.connections.set(id, connection);
        this.recentFailures.delete(id);
        await connection.connect();
        logger.info("Reconnected session: %s", id);
      } catch (error) {
        if (connection) await this.discardFailedConnection(id, connection);
        logger.error("Failed to reconnect session %s: %s", id, errorToString(error));
      }
    }
  }

  /**
   * Create or reconnect a session.
   */
  async createSession(
    sessionId: string,
    options: SessionOptions,
  ): Promise<{ qrCode?: string; pairingCode?: string }> {
    return this.withLifecycle(sessionId, () => this.startSession(sessionId, options));
  }

  private async startSession(sessionId: string, options: SessionOptions) {
    // If session exists and is connected, return existing state
    const existing = this.connections.get(sessionId);
    if (existing?.isConnected) {
      return { qrCode: existing.qrCode ?? undefined };
    }
    if (existing?.getOptions().recoveryAccount || await this.recoveryBoundId(sessionId)) {
      throw new SessionRecoveryError("SESSION_RECOVERY_REQUIRED", "Use session recovery or explicitly delete the existing session first");
    }

    // If exists but not connected, clean up
    if (existing) {
      await existing.destroy();
      this.connections.delete(sessionId);
    }

    // Enforce maximum session limit
    if (this.connections.size >= config.maxSessions) {
      throw new Error(
        `Maximum session limit (${config.maxSessions}) reached. Delete unused sessions first.`,
      );
    }

    const connection = new BaileysConnection(sessionId, {
      ...options,
      onConnectionClose: () => {
        this.recordClosedSession(sessionId, connection);
        options.onConnectionClose?.();
      },
    });

    this.connections.set(sessionId, connection);
    this.recentFailures.delete(sessionId);
    const result = await connection.connect();
    logger.info("Session created: %s (active: %d)", sessionId, this.connections.size);

    return result;
  }

  /**
   * Reconnect one saved session without creating or deleting credentials.
   *
   * Managers may reconnect assigned sessions, but must not go through the
   * create endpoint (which can opt into freshAuth/delete). Metadata is restored
   * so webhook/AI/routing settings survive the reconnect.
   */
  async reconnectSession(sessionId: string): Promise<{ qrCode?: string; pairingCode?: string }> {
    return this.withLifecycle(sessionId, () => {
      if (this.connections.get(sessionId)?.sessionHealth.pairingMethod) {
        throw new SessionRecoveryError("SESSION_BUSY", "Recovery pairing is already in progress");
      }
      return this.reconnectSavedSession(sessionId);
    });
  }

  private async withLifecycle<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    assertValidSessionId(sessionId);
    const id = sessionId.toLowerCase();
    if (this.lifecycle.has(id)) throw new SessionRecoveryError("SESSION_BUSY", "Another session operation is in progress");
    this.lifecycle.add(id);
    try {
      return await work();
    } finally {
      this.lifecycle.delete(id);
    }
  }

  /** Never interrupts an open connection, pending QR, or an automatic retry. */
  async recoverSession(sessionId: string, action: "reconnect" | "pair", method: RecoveryPairingMethod = "qr"): Promise<SessionHealth> {
    return this.withLifecycle(sessionId, async () => {
      const existing = this.connections.get(sessionId);
      if (existing) {
        const health = existing.sessionHealth;
        if (action === "reconnect" || (health.state === "pairing" && health.pairingMethod === method)) return health;
        if (health.connected) throw new SessionRecoveryError("SESSION_CONNECTED", "The session is still connected");
        if (health.nextRetryAt !== null) throw new SessionRecoveryError("SESSION_RETRY_SCHEDULED", "Wait for the scheduled reconnect");
        throw new SessionRecoveryError("SESSION_BUSY", "Wait for the active connection or pairing attempt to finish");
      }
      if (this.restoringStartupSessions) throw new SessionRecoveryError("SESSION_BUSY", "Saved sessions are still loading");
      const saved = await listKnownSessions<SessionMetadata>({ requireAvailable: true }).catch(() => {
        throw new SessionRecoveryError("SESSION_STORAGE_UNAVAILABLE", "Cannot read saved sessions", 503);
      });
      const metadata = saved.find((entry) => entry.id === sessionId)?.metadata;
      if (!metadata) throw new SessionRecoveryError("SESSION_NOT_FOUND", "Saved session not found", 404);
      if (this.connections.size >= config.maxSessions) {
        throw new SessionRecoveryError("SESSION_LIMIT_REACHED", "Maximum session limit reached");
      }
      const previous = this.recentFailures.get(sessionId);
      if (action === "reconnect" && previous?.state === "pair_required") return previous;
      const savedAccount = action === "reconnect" || !metadata.recoveryAccount ? await this.savedRecoveryAccount(sessionId) : undefined;
      const account = metadata.recoveryAccount ?? savedAccount;
      if (!account) throw new SessionRecoveryError("SESSION_IDENTITY_UNVERIFIED", "The previous WhatsApp number could not be verified. Ask an administrator to review the session.");
      const pinned = { ...metadata, recoveryAccount: account };
      if (action === "reconnect" && !savedAccount && metadata.recoveryAccount) {
        const health: SessionHealth = { connected: false, state: "pair_required", reason: "auth_missing", nextRetryAt: null, pairingMethod: null };
        this.recentFailures.set(sessionId, health);
        return health;
      }
      if (action === "pair") await resetAuthForPairing(sessionId, pinned);
      await this.reconnectSavedSession(sessionId, pinned, action === "pair" ? method : undefined);
      const health = this.getSessionHealth(sessionId);
      if (!health) throw new SessionRecoveryError("SESSION_START_FAILED", "The connection could not be started", 503);
      return health;
    });
  }

  private async recoveryBoundId(sessionId: string): Promise<string | undefined> {
    const folded = sessionId.toLowerCase();
    const sessions = await listKnownSessions<SessionMetadata>({ requireAvailable: true });
    return sessions.find((entry) => entry.metadata?.recoveryAccount && entry.id.toLowerCase() === folded)?.id;
  }

  private async savedRecoveryAccount(sessionId: string) {
    const { state: { creds } } = await useAuthState(sessionId);
    if (creds.pairingCode && !creds.account) return undefined;
    return recoveryAccountOf(creds.me?.id);
  }

  private async reconnectSavedSession(
    sessionId: string,
    known?: SessionMetadata,
    recoveryPairingMethod?: RecoveryPairingMethod,
  ): Promise<{ qrCode?: string; pairingCode?: string }> {
    const existing = this.connections.get(sessionId);
    if (existing?.isConnected) {
      return { qrCode: existing.qrCode ?? undefined };
    }

    const metadata = known ?? (await listKnownSessions<SessionMetadata>())
      .find((entry) => entry.id === sessionId)?.metadata ?? existing?.getSessionMetadata();
    if (!metadata) {
      throw new Error(`Session "${sessionId}" has no saved auth state`);
    }

    if (existing) {
      await existing.destroy();
      this.connections.delete(sessionId);
    }

    if (this.connections.size >= config.maxSessions) {
      throw new Error(
        `Maximum session limit (${config.maxSessions}) reached. Delete unused sessions first.`,
      );
    }

    const connection = new BaileysConnection(sessionId, {
      recoveryAccount: metadata.recoveryAccount,
      recoveryPairingMethod,
      ownerId: metadata.ownerId,
      sessionName: metadata.sessionName,
      clientName: metadata.clientName,
      webhookUrl: metadata.webhookUrl,
      webhookSecret: metadata.webhookSecret,
      webhookSecretPrevious: metadata.webhookSecretPrevious,
      webhookSecretPreviousExpiresAt: metadata.webhookSecretPreviousExpiresAt,
      webhookEvents: metadata.webhookEvents,
      includeMedia: metadata.includeMedia,
      syncFullHistory: metadata.syncFullHistory,
      autoReply: metadata.autoReply,
      routing: metadata.routing,
      ai: metadata.ai,
      groupReply: metadata.groupReply,
      groupMemory: metadata.groupMemory,
      autoReadMessages: metadata.autoReadMessages,
      autoMarkOnline: metadata.autoMarkOnline,
      rejectCalls: metadata.rejectCalls,
      isReconnect: true,
      onConnectionClose: () => this.recordClosedSession(sessionId, connection),
    });

    this.connections.set(sessionId, connection);
    this.recentFailures.delete(sessionId);
    try {
      const result = await connection.connect();
      logger.info("Session reconnected: %s (active: %d)", sessionId, this.connections.size);
      return result;
    } catch (error) {
      await this.discardFailedConnection(sessionId, connection);
      throw error;
    }
  }

  private recordClosedSession(sessionId: string, connection: BaileysConnection) {
    if (this.connections.get(sessionId) !== connection) return;
    const health = connection.sessionHealth;
    if (health.reason) this.recentFailures.set(sessionId, health);
    this.connections.delete(sessionId);
    logger.debug("Session closed: %s (active: %d)", sessionId, this.connections.size);
  }

  private async discardFailedConnection(sessionId: string, connection: BaileysConnection) {
    // Auth may have failed before history was loaded. Do not flush an empty store.
    connection.markDeleted();
    try {
      await connection.destroy();
    } catch (err) {
      logger.error("Failed to dispose startup socket for %s: %s", sessionId, errorToString(err));
    } finally {
      if (this.connections.get(sessionId) === connection) this.connections.delete(sessionId);
    }
  }

  /**
   * Get an active connection by session ID.
   */
  getSession(sessionId: string): BaileysConnection {
    const conn = this.connections.get(sessionId);
    if (!conn) throw new BaileysNotConnectedError();
    return conn;
  }

  /**
   * Check if a session exists.
   */
  hasSession(sessionId: string): boolean {
    return this.connections.has(sessionId);
  }

  getLiveSessionOwner(sessionId: string): string | undefined {
    return this.connections.get(sessionId)?.getOptions().ownerId;
  }

  /**
   * Get session status.
   */
  getSessionStatus(sessionId: string): {
    exists: boolean;
    connected: boolean;
    user: unknown;
    qrCode: string | null;
  } {
    const conn = this.connections.get(sessionId);
    return {
      exists: !!conn,
      connected: conn?.isConnected ?? false,
      user: conn?.user ?? null,
      qrCode: conn?.qrCode ?? null,
    };
  }

  getSessionHealth(sessionId: string): SessionHealth | undefined {
    return this.connections.get(sessionId)?.sessionHealth ?? this.recentFailures.get(sessionId);
  }

  getRecoveryCode(sessionId: string): string | null {
    return this.connections.get(sessionId)?.pairingCode ?? null;
  }

  hasPendingRecovery(sessionId: string): boolean {
    const connection = this.connections.get(sessionId);
    return Boolean(connection && !connection.isConnected && connection.getOptions().recoveryAccount);
  }

  nextRetryAt(sessionId: string): number | null {
    return this.connections.get(sessionId)?.nextRetryAt ?? null;
  }

  /**
   * List all active sessions.
   */
  listSessionIdentities(): Array<{ sessionId: string; sessionName?: string }> {
    return [...this.connections].map(([sessionId, connection]) => ({
      sessionId,
      sessionName: connection.getOptions().sessionName,
    }));
  }

  listSessions(): Array<{
    sessionId: string;
    sessionName?: string;
    ownerId: string;
    connected: boolean;
    user: unknown;
    webhookUrl: string;
    hasWebhookSecret: boolean;
    webhookSecretLast4: string;
    webhookEvents: string[];
    autoReply: SessionMetadata["autoReply"];
    autoReadMessages: boolean | undefined;
    autoMarkOnline: boolean | undefined;
    rejectCalls: boolean | undefined;
    /** Epoch ms of the newest known chat activity, or null when never seen. */
    lastActiveAt: number | null;
    aiPending: number;
  }> {
    return [...this.connections.entries()].map(([id, conn]) => {
      const secret = conn.getOptions().webhookSecret || "";
      let lastActiveAt: number | null = null;
      for (const chat of conn.getStore().chats.values()) {
        const timestamp = Number(chat.conversationTimestamp || 0);
        if (timestamp > 0) {
          lastActiveAt = Math.max(lastActiveAt ?? 0, timestamp * 1000);
        }
      }
      return {
        sessionId: id,
        sessionName: conn.getOptions().sessionName,
        ownerId: conn.getOptions().ownerId || "",
        connected: conn.isConnected,
        user: conn.user,
        webhookUrl: conn.getOptions().webhookUrl || "",
        hasWebhookSecret: secret.length > 0,
        webhookSecretLast4: secret ? secret.slice(-4) : "",
        webhookEvents: conn.getOptions().webhookEvents || [],
        autoReply: conn.getOptions().autoReply,
        autoReadMessages: conn.getOptions().autoReadMessages,
        autoMarkOnline: conn.getOptions().autoMarkOnline,
        rejectCalls: conn.getOptions().rejectCalls,
        lastActiveAt,
        aiPending: conn.aiPending,
      };
    });
  }

  /**
   * Delete a session and its auth state.
   */
  async deleteSession(sessionId: string): Promise<void> {
    return this.withLifecycle(sessionId, () => this.removeSession(sessionId));
  }

  private async removeSession(sessionId: string): Promise<void> {
    const pinnedId = await this.recoveryBoundId(sessionId);
    if (pinnedId && pinnedId !== sessionId) {
      throw new SessionRecoveryError("SESSION_ID_CASE_MISMATCH", "Use the exact Session ID when deleting a recovery-bound session");
    }
    // Revoke scoped credentials before making this ID available to another account.
    const revokedKeys = await revokeApiKeysForSession(sessionId);
    const conn = this.connections.get(sessionId);
    if (conn) {
      // Tombstone first: close events can fire twice and would rewrite the file.
      conn.markDeleted();
      await conn.logout();
      this.connections.delete(sessionId);
    }
    await deleteAuthState(sessionId);
    this.recentFailures.delete(sessionId);
    deleteChatRoomWork(sessionId);

    if (revokedKeys > 0) {
      logger.info("Revoked %d API key(s) bound to deleted session %s", revokedKeys, sessionId);
    }

    logger.info("Session deleted: %s (active: %d)", sessionId, this.connections.size);
  }

  /**
   * Update runtime session settings and persist metadata.
   */
  async updateSessionSettings(sessionId: string, options: Partial<SessionOptions>): Promise<void> {
    const conn = this.connections.get(sessionId);
    if (!conn) throw new BaileysNotConnectedError();

    conn.updateOptions(options);
    await updateSessionMetadata(sessionId, conn.getSessionMetadata());
    logger.info("Session settings updated: %s", sessionId);
  }

  /**
   * Graceful shutdown — save all stores and clean up.
   */
  async shutdown(): Promise<void> {
    logger.info("Shutting down %d sessions...", this.connections.size);
    const promises = [...this.connections.values()].map((conn) => conn.destroy());
    await Promise.allSettled(promises);
    this.connections.clear();
  }
}

// Singleton
const connectionManager = new ConnectionManager();
export default connectionManager;
