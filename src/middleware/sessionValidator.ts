import type { Context, Next } from "hono";
import connectionManager from "@/baileys/connectionManager";
import { error } from "@/lib/response";
import { authAllowsSession } from "@/middleware/auth";
import { SESSION_ID_REGEX } from "@/schemas/session";

/**
 * Check format and scope before looking up a session, regardless of where the
 * request carries its ID. Call only after the route's authentication middleware.
 */
export function requireRestSession(c: Context, sessionId: string | undefined) {
  if (!sessionId) {
    return error(c, "Session ID is required", 400);
  }

  if (!SESSION_ID_REGEX.test(sessionId)) {
    return error(
      c,
      "Invalid session ID format (alphanumeric, hyphens, underscores, max 64 chars)",
      400,
    );
  }

  if (!authAllowsSession(c, sessionId)) {
    return error(c, `API key is not scoped to session "${sessionId}"`, 403, undefined, {
      hint: "Use a key scoped to this session, or ask an administrator for access.",
      retryable: false,
    });
  }

  if (!connectionManager.hasSession(sessionId)) {
    return error(c, `Session '${sessionId}' not found`, 404);
  }

  return null;
}

export async function sessionValidator(c: Context, next: Next) {
  return requireRestSession(c, c.req.param("sessionId")) ?? next();
}
