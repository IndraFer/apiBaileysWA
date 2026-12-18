import { Hono } from "hono";
import connectionManager from "@/baileys/connectionManager";
import { getMessageMedia } from "@/baileys/helpers/downloadMedia";
import { ChatMediaError } from "@/dashboard/chatMediaCache";
import { error, success } from "@/lib/response";
import { authMiddleware } from "@/middleware/auth";
import { sessionValidator } from "@/middleware/sessionValidator";
import { downloadMediaSchema } from "@/schemas/chat";

const mediaRoutes = new Hono();

mediaRoutes.use("*", authMiddleware);

/**
 * POST /media/:sessionId/download
 * Download media from a message (returns base64).
 */
mediaRoutes.post("/:sessionId/download", sessionValidator, async (c) => {
  const sessionId = c.req.param("sessionId") ?? "";
  const parsed = downloadMediaSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return error(c, "remoteJid and messageId are required", 400);
  const { remoteJid, messageId } = parsed.data;

  try {
    const session = connectionManager.getSession(sessionId);
    const store = session.getStore();
    const message = store.getMessage(remoteJid, messageId);

    if (!message) {
      return error(c, "Message not found in store", 404);
    }

    const media = await getMessageMedia(message);
    if (!media) {
      return error(c, "No media found in this message", 400);
    }

    return success(c, media, "Media downloaded successfully");
  } catch (err) {
    if (err instanceof ChatMediaError) return error(c, err.message, err.status);
    return error(c, `Failed to download media: ${(err as Error).message}`);
  }
});

// Legacy files lack a reliable owner. Never serve them by message ID alone.
mediaRoutes.get("/file/:id", (c) => {
  c.header("Cache-Control", "no-store");
  return error(c, "Use POST /media/:sessionId/download for retained messages", 410);
});

export default mediaRoutes;
