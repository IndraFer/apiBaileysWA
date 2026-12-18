import { Hono } from "hono";
import connectionManager from "@/baileys/connectionManager";
import { readJsonObject } from "@/lib/request";
import { error, success } from "@/lib/response";
import { authMiddleware } from "@/middleware/auth";
import { sessionValidator } from "@/middleware/sessionValidator";
import { outboundMediaUrl } from "@/schemas/chat";
import { fetchOutboundMedia, OutboundMediaError } from "@/services/outboundMedia";
import { extractPhone, formatPhone } from "@/utils/phone";

const profileRoutes = new Hono();

profileRoutes.use("*", authMiddleware);

/**
 * GET /profile/:sessionId
 * Get own profile info.
 */
profileRoutes.get("/:sessionId", sessionValidator, async (c) => {
  const sessionId = c.req.param("sessionId") ?? "";

  try {
    const session = connectionManager.getSession(sessionId);
    const user = session.user;
    if (!user) return error(c, "User info not available", 404);

    const phone = extractPhone(user.id);
    let image: string | undefined;
    let status: unknown;

    try {
      image = await session.profilePictureUrl(user.id, "image");
    } catch {
      /* no image */
    }

    try {
      status = await session.fetchStatus(`${phone}@s.whatsapp.net`);
    } catch {
      /* no status */
    }

    return success(c, {
      id: user.id,
      name: user.name,
      phone,
      image,
      status,
    });
  } catch (err) {
    return error(c, `Failed to get profile: ${(err as Error).message}`);
  }
});

/**
 * PATCH /profile/:sessionId/status
 * Update profile status text.
 */
profileRoutes.patch("/:sessionId/status", sessionValidator, async (c) => {
  const sessionId = c.req.param("sessionId") ?? "";
  const status = (await readJsonObject(c.req))?.status;
  if (typeof status !== "string") return error(c, "Status must be a string", 400);

  try {
    const session = connectionManager.getSession(sessionId);
    await session.updateProfileStatus(status);
    return success(c, null, "Profile status updated");
  } catch (err) {
    return error(c, `Failed to update status: ${(err as Error).message}`);
  }
});

/**
 * PATCH /profile/:sessionId/name
 * Update display name.
 */
profileRoutes.patch("/:sessionId/name", sessionValidator, async (c) => {
  const sessionId = c.req.param("sessionId") ?? "";
  const name = (await readJsonObject(c.req))?.name;
  if (typeof name !== "string") return error(c, "Name must be a string", 400);

  try {
    const session = connectionManager.getSession(sessionId);
    await session.updateProfileName(name);
    return success(c, null, "Profile name updated");
  } catch (err) {
    return error(c, `Failed to update name: ${(err as Error).message}`);
  }
});

/**
 * PATCH /profile/:sessionId/picture
 * Update profile picture.
 */
profileRoutes.patch("/:sessionId/picture", sessionValidator, async (c) => {
  const sessionId = c.req.param("sessionId") ?? "";
  const url = outboundMediaUrl.safeParse((await readJsonObject(c.req))?.url);
  if (!url.success) return error(c, "Invalid image URL", 400);

  try {
    const session = connectionManager.getSession(sessionId);
    const user = session.user;
    if (!user) return error(c, "User info not available", 404);

    const phone = extractPhone(user.id);
    await session.updateProfilePicture(`${phone}@s.whatsapp.net`, await fetchOutboundMedia(url.data));
    return success(c, null, "Profile picture updated");
  } catch (err) {
    if (err instanceof OutboundMediaError) return error(c, err.message, 400);
    return error(c, `Failed to update picture: ${(err as Error).message}`);
  }
});

/**
 * GET /profile/:sessionId/picture/:jid
 * Get profile picture URL of any user or group.
 */
profileRoutes.get("/:sessionId/picture/:jid", sessionValidator, async (c) => {
  const sessionId = c.req.param("sessionId") ?? "";
  const jid = c.req.param("jid") ?? "";
  const type = (c.req.query("type") as "preview" | "image") ?? "image";

  try {
    const session = connectionManager.getSession(sessionId);
    const url = await session.profilePictureUrl(jid, type);
    return success(c, { jid, profilePictureUrl: url || null });
  } catch (err) {
    if ((err as Error).message === "item-not-found") {
      return error(c, "Profile picture not found", 404);
    }
    return error(c, `Failed to get picture: ${(err as Error).message}`);
  }
});

/**
 * POST /profile/:sessionId/block
 * Block or unblock a user.
 */
profileRoutes.post("/:sessionId/block", sessionValidator, async (c) => {
  const sessionId = c.req.param("sessionId") ?? "";
  const { jid, action } = (await readJsonObject(c.req)) ?? {};
  if (typeof jid !== "string" || !jid.trim() || (action !== "block" && action !== "unblock")) {
    return error(c, "Provide a JID and an action of block or unblock", 400);
  }

  try {
    const session = connectionManager.getSession(sessionId);
    const formattedJid = formatPhone(jid);
    await session.updateBlockStatus(formattedJid, action);
    return success(c, null, `User ${action}ed successfully`);
  } catch (err) {
    return error(c, `Failed to ${action} user: ${(err as Error).message}`);
  }
});

export default profileRoutes;
