/**
 * Send a message requested by an external agent using a session-specific reply
 * token. Gateway routing holds govern gateway-initiated replies, not this API.
 */
import { timingSafeEqual } from "node:crypto";
import type { WAMessage } from "@whiskeysockets/baileys";
import { Hono } from "hono";
import connectionManager from "@/baileys/connectionManager";
import config from "@/config";
import { error, success } from "@/lib/response";
import { isValidSessionId } from "@/lib/sessionId";
import { sendMessageSchema } from "@/schemas/chat";
import { prepareOutboundMessage } from "@/services/outboundMedia";
import { formatGroup, formatPhone } from "@/utils/phone";

const agentRoutes = new Hono();

function tokenMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** POST /agent/:sessionId/reply */
agentRoutes.post("/:sessionId/reply", async (c) => {
  const sessionId = c.req.param("sessionId");
  if (!config.ai.replyTokens.size) return error(c, "Not found", 404);
  if (!isValidSessionId(sessionId)) return error(c, "Invalid session ID", 400);
  const expected = config.ai.replyTokens.get(sessionId);
  const provided = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") || "")?.[1].trim();
  if (!provided || !expected || !tokenMatches(provided, expected)) {
    return error(c, "Unauthorized", 401);
  }
  if (!connectionManager.hasSession(sessionId)) return error(c, "Session not found", 404);
  const parsed = sendMessageSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return error(c, parsed.error.issues[0].message, 400);

  const { receiver, message, isGroup, quoted } = parsed.data;

  try {
    const session = connectionManager.getSession(sessionId);
    const isLid = !isGroup && /^\d+(?::\d+)?@lid$/.test(receiver);
    const jid = isGroup ? formatGroup(receiver) : isLid ? receiver : formatPhone(receiver);
    if (!isGroup && !isLid && !(await session.isOnWhatsApp(jid))) {
      return error(c, "The receiver number is not registered on WhatsApp", 400);
    }
    const result = await session.sendMessage(jid, await prepareOutboundMessage(message), {
      quoted: quoted as WAMessage,
    });
    return success(
      c,
      { key: result?.key, messageTimestamp: result?.messageTimestamp },
      "Reply sent",
    );
  } catch (err) {
    return error(c, (err as Error).message, 400);
  }
});

export default agentRoutes;
