import { jidDecode, jidNormalizedUser } from "@whiskeysockets/baileys";

/** Use only a WhatsApp phone-number JID, never the digits of a LID. */
export function recoveryAccountOf(jid: string | undefined): string | undefined {
  if (!jid) return undefined;
  const decoded = jidDecode(jidNormalizedUser(jid));
  if (decoded?.server !== "s.whatsapp.net" || !/^[1-9]\d{6,14}$/.test(decoded.user)) return undefined;
  return decoded.user;
}
