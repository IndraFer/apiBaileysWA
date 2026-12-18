/**
 * Agent reply route.
 *
 * The AI webhook driver hands an inbound message to an external agent, and that
 * agent answers over HTTP. Those replies must not talk over a human, but they
 * arrive on the same wire as ordinary business sends — and the generic send route
 * cannot tell them apart. Blocking that route during a takeover would also block
 * legitimate transactional mail.
 *
 * So the agent gets its own route, authenticated with a session reply token, which
 * re-checks ownership at the moment of sending. This is deliberately separate
 * from `/chats/:sessionId/send`.
 */
import { timingSafeEqual } from "node:crypto";
import type { WAMessage } from "@whiskeysockets/baileys";
import { Hono } from "hono";
import { z } from "zod";
import { HumanTakeoverError } from "@/baileys/connection";
import connectionManager from "@/baileys/connectionManager";
import config from "@/config";
import logger from "@/lib/logger";
import { error, success } from "@/lib/response";
import { isValidSessionId } from "@/lib/sessionId";
import { sendMessageSchema } from "@/schemas/chat";
import { prepareOutboundMessage } from "@/services/outboundMedia";
import { formatGroup, formatPhone } from "@/utils/phone";

const agentRoutes = new Hono();
const agentReplySchema = sendMessageSchema.extend({
  sourceTimestamp: z.number().int().positive().optional(),
});

function tokenMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * POST /agent/:sessionId/reply
 * Send an agent reply, unless a human owns the conversation right now.
 */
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
  const parsed = agentReplySchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return error(c, parsed.error.issues[0].message, 400);

  const { receiver, message, isGroup, quoted, sourceTimestamp } = parsed.data;

  try {
    const session = connectionManager.getSession(sessionId);
    const isLid = !isGroup && /^\d+(?::\d+)?@lid$/.test(receiver);
    const jid = isGroup ? formatGroup(receiver) : isLid ? receiver : formatPhone(receiver);
    const startedAt = Math.min(Date.now(), sourceTimestamp ?? Date.now());
    session.assertAgentTurnAllowed(jid, sourceTimestamp === undefined ? undefined : startedAt);
    if (!isGroup && !isLid && !(await session.isOnWhatsApp(jid))) {
      return error(c, "The receiver number is not registered on WhatsApp", 400);
    }
    const result = await session.sendAutomaticMessage(jid, await prepareOutboundMessage(message), {
      quoted: quoted as WAMessage,
      startedAt,
    });
    return success(
      c,
      { key: result?.key, messageTimestamp: result?.messageTimestamp },
      "Reply sent",
    );
  } catch (err) {
    if (err instanceof HumanTakeoverError) {
      logger.debug("[AgentReply] refused for %s: %s", sessionId, err.message);
      return c.json(
        {
          success: false,
          message: err.message,
          data: { humanOwned: true, humanOwnedUntil: err.until },
        },
        409,
      );
    }
    return error(c, (err as Error).message, 400);
  }
});

export default agentRoutes;
