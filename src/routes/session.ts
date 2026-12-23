import { type Context, Hono } from "hono";
import { listKnownSessions } from "@/baileys/authState";
import connectionManager, { SessionRecoveryError } from "@/baileys/connectionManager";
import type { SessionHealth } from "@/baileys/types";
import logger from "@/lib/logger";
import { readJsonObject } from "@/lib/request";
import { error, success } from "@/lib/response";
import {
  type AuthData,
  authAllowsSession,
  authMiddleware,
  enforcedAuthMiddleware,
  isAdminApiAuth,
} from "@/middleware/auth";
import { rateLimit, sessionRateLimit } from "@/middleware/rateLimit";
import { createSessionSchema, SESSION_ID_REGEX } from "@/schemas/session";
import { keyAllowsSession } from "@/services/apiKeys";
import { normalizeAutoReplyConfig } from "@/services/autoReply";

const sessionRoutes = new Hono<{ Variables: { auth: AuthData | undefined } }>();

// This health endpoint verifies key identity even in development. Register it
// before the legacy middleware so credentials are checked only once.
sessionRoutes.get("/:sessionId/status", enforcedAuthMiddleware, async (c) => {
  const id = c.req.param("sessionId") ?? "";
  const auth = c.get("auth");
  const absent = () => c.json({ success: false, message: "Session not found", data: null }, 404);
  c.header("Cache-Control", "no-store");
  if (
    !SESSION_ID_REGEX.test(id) ||
    !auth?.sessions?.length ||
    !keyAllowsSession(auth.sessions, id)
  ) {
    return absent();
  }

  const status = connectionManager.getSessionStatus(id);
  if (!status.exists) {
    try {
      if (!(await listKnownSessions({ requireAvailable: true })).some((entry) => entry.id === id)) return absent();
    } catch {
      return c.json({ success: false, message: "Session status unavailable", data: null }, 503);
    }
  }

  const nextRetryAt = connectionManager.nextRetryAt(id);
  const data: SessionHealth = connectionManager.getSessionHealth(id) ?? {
    connected: status.connected,
    state: status.connected ? "connected" : nextRetryAt !== null ? "retry_scheduled" : "disconnected",
    reason: null,
    nextRetryAt,
    pairingMethod: null,
  };
  return c.json({ success: data.connected, data }, data.connected ? 200 : 503);
});

const recoveryLimit = rateLimit({
  windowMs: 60_000,
  max: 3,
  keyGenerator: (c) => `recovery:${c.req.param("sessionId")}`,
});

function isRecoveryKey(auth: AuthData | undefined, id: string): auth is AuthData {
  return auth?.sessionRecovery === true && auth.role === "user" &&
    auth.sessions?.length === 1 && auth.sessions[0] === id;
}

async function recover(c: Context, action: "reconnect" | "pair") {
  c.header("Cache-Control", "no-store");
  const id = c.req.param("sessionId") ?? "";
  const auth = c.get("auth") as AuthData | undefined;
  if (!isRecoveryKey(auth, id)) {
    return error(c, "A recovery-enabled Session Key for this session is required", 403, "SESSION_RECOVERY_KEY_REQUIRED");
  }
  if (!SESSION_ID_REGEX.test(id)) return error(c, "Invalid session ID", 400);
  const body = action === "pair" ? await readJsonObject(c.req) : null;
  if (action === "pair" && body?.confirm !== true) {
    return error(c, "Pairing again requires confirm: true", 400, "SESSION_PAIR_CONFIRMATION_REQUIRED");
  }
  const method = body?.method === undefined ? "qr" : body.method;
  if ((method !== "qr" && method !== "code") || (body && Object.keys(body).some((key) => key !== "confirm" && key !== "method"))) {
    return error(c, "Use method: qr or code. The gateway uses the previously verified phone number.", 400, "SESSION_PAIR_INVALID_METHOD");
  }
  const limited = await recoveryLimit(c, async () => {});
  if (limited) return limited;
  try {
    const data = action === "pair" ? await connectionManager.recoverSession(id, action, method) : await connectionManager.recoverSession(id, action);
    logger.info("[Session Recovery] %s session=%s key=%s state=%s", action, id, auth.keyId, data.state);
    return success(c, data);
  } catch (err) {
    if (err instanceof SessionRecoveryError) return error(c, err.message, err.status, err.code);
    logger.error("[Session Recovery] %s failed session=%s key=%s", action, id, auth.keyId);
    return error(c, "Session recovery could not be confirmed. Check status before retrying.", 503, "SESSION_RECOVERY_UNAVAILABLE");
  }
}

sessionRoutes.post("/:sessionId/reconnect", enforcedAuthMiddleware, (c) => recover(c, "reconnect"));
sessionRoutes.post("/:sessionId/pair", enforcedAuthMiddleware, (c) => recover(c, "pair"));

sessionRoutes.get("/:sessionId/pair", enforcedAuthMiddleware, (c) => {
  c.header("Cache-Control", "no-store");
  const id = c.req.param("sessionId") ?? "";
  if (!isRecoveryKey(c.get("auth"), id)) {
    return error(c, "A recovery-enabled Session Key for this session is required", 403, "SESSION_RECOVERY_KEY_REQUIRED");
  }
  if (!SESSION_ID_REGEX.test(id)) return error(c, "Invalid session ID", 400);
  const health = connectionManager.getSessionHealth(id);
  if (health?.state !== "pairing" || !health.pairingMethod) {
    return error(c, "No recovery pairing is pending. Check session status.", 409, "SESSION_PAIR_NOT_PENDING");
  }
  return health.pairingMethod === "code"
    ? success(c, { pairingMethod: "code", pairingCode: connectionManager.getRecoveryCode(id) })
    : success(c, { pairingMethod: "qr", qrCode: connectionManager.getSessionStatus(id).qrCode });
});

// The recovery QR must stay scoped even when legacy routes bypass auth in development.
sessionRoutes.get("/:sessionId/qr", enforcedAuthMiddleware, (c) => {
  c.header("Cache-Control", "no-store");
  const sessionId = c.req.param("sessionId") ?? "";
  if (!SESSION_ID_REGEX.test(sessionId)) return error(c, "Invalid session ID", 400);
  if (connectionManager.hasPendingRecovery(sessionId) && !isRecoveryKey(c.get("auth"), sessionId)) {
    return error(c, "A recovery-enabled Session Key for this session is required", 403, "SESSION_RECOVERY_KEY_REQUIRED");
  }
  const auth = c.get("auth");
  if (auth?.role === "user" && !keyAllowsSession(auth.sessions, sessionId)) {
    return error(c, `API key is not scoped to session "${sessionId}"`, 403);
  }
  const status = connectionManager.getSessionStatus(sessionId);
  if (!status.exists) return error(c, "Session not found", 404);
  if (status.connected) return success(c, { connected: true }, "Session is already connected");
  return success(c, { qrCode: status.qrCode }, status.qrCode ? "QR code available" : "QR code not yet generated");
});

sessionRoutes.use("*", authMiddleware);

/**
 * POST /sessions/:sessionId
 * Create a new session (QR code or pairing code).
 */
sessionRoutes.post("/:sessionId", sessionRateLimit, async (c) => {
  if (!isAdminApiAuth(c)) {
    return error(c, "Forbidden: only an admin key may create sessions", 403);
  }
  const sessionId = c.req.param("sessionId") ?? "";

  // Validate session ID format
  if (!SESSION_ID_REGEX.test(sessionId)) {
    return error(
      c,
      "Invalid session ID format (alphanumeric, hyphens, underscores, max 64 chars)",
      400,
    );
  }

  const parsed = createSessionSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return error(c, parsed.error.issues[0].message, 400);
  const body = parsed.data;

  try {
    if (body.freshAuth) {
      // Force a clean auth state so QR/pairing starts from a fresh login.
      await connectionManager.deleteSession(sessionId);
    }

    const result = await connectionManager.createSession(sessionId, {
      clientName: body.clientName,
      webhookUrl: body.webhookUrl || undefined,
      webhookSecret: body.webhookSecret || undefined,
      usePairingCode: body.usePairingCode ?? false,
      phoneNumber: body.phoneNumber,
      includeMedia: body.includeMedia,
      syncFullHistory: body.syncFullHistory ?? false,
    });

    if (result.pairingCode) {
      return success(
        c,
        { pairingCode: result.pairingCode },
        "Pairing code generated. Enter it on your phone.",
      );
    }

    return success(c, { qrCode: result.qrCode }, "Session created. Scan the QR code to connect.");
  } catch (err) {
    return error(c, `Failed to create session: ${(err as Error).message}`);
  }
});

/**
 * GET /sessions
 * List all active sessions.
 */
sessionRoutes.get("/", (c) => {
  const sessions = connectionManager
    .listSessions()
    .filter((session) => authAllowsSession(c, String(session.sessionId || "")));
  return success(c, sessions);
});

/**
 * GET /sessions/:sessionId
 * Get session status.
 */
sessionRoutes.get("/:sessionId", (c) => {
  const sessionId = c.req.param("sessionId") ?? "";
  if (!authAllowsSession(c, sessionId)) {
    return error(c, `API key is not scoped to session "${sessionId}"`, 403);
  }
  const status = connectionManager.getSessionStatus(sessionId);
  if (connectionManager.hasPendingRecovery(sessionId)) {
    c.header("Cache-Control", "no-store");
    return success(c, { ...status, qrCode: null });
  }
  return success(c, status);
});

/**
 * PATCH /sessions/:sessionId/settings
 * Update settings for an active session.
 */
sessionRoutes.patch("/:sessionId/settings", async (c) => {
  const sessionId = c.req.param("sessionId") ?? "";
  if (!authAllowsSession(c, sessionId)) {
    return error(c, `API key is not scoped to session "${sessionId}"`, 403);
  }
  const parsed = createSessionSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return error(c, parsed.error.issues[0].message, 400);
  const body = parsed.data;

  try {
    const currentSecret = connectionManager.getSession(sessionId).getOptions().webhookSecret;
    await connectionManager.updateSessionSettings(sessionId, {
      clientName: body.clientName,
      webhookUrl: body.webhookUrl || undefined,
      // Blank keeps the existing secret; there is no secret in list responses.
      webhookSecret: body.webhookSecret?.trim() || currentSecret,
      includeMedia: body.includeMedia,
      syncFullHistory: body.syncFullHistory,
      autoReply: normalizeAutoReplyConfig(body.autoReply),
    });
    return success(c, null, "Session settings updated successfully");
  } catch (err) {
    return error(c, `Failed to update settings: ${(err as Error).message}`);
  }
});

/**
 * DELETE /sessions/:sessionId
 * Logout and delete a session.
 */
sessionRoutes.delete("/:sessionId", async (c) => {
  if (!isAdminApiAuth(c)) {
    return error(c, "Forbidden: only an admin key may delete sessions", 403);
  }
  const sessionId = c.req.param("sessionId") ?? "";

  try {
    await connectionManager.deleteSession(sessionId);
    return success(c, null, "Session deleted successfully");
  } catch (err) {
    return error(c, `Failed to delete session: ${(err as Error).message}`);
  }
});

export default sessionRoutes;
