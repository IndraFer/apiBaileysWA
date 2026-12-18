import {
  type BaileysEventMap,
  normalizeMessageContent,
  type WAMessage,
} from "@whiskeysockets/baileys";

export type MessageReaction = BaileysEventMap["messages.reaction"][number];

export function reactionContent(message: WAMessage) {
  const content = normalizeMessageContent(message.message);
  return content?.reactionMessage || content?.encReactionMessage ? content : null;
}

export function reactionFromMessage(message: WAMessage): MessageReaction | null {
  const reaction = reactionContent(message)?.reactionMessage;
  if (!reaction?.key?.id) return null;
  const remoteJid = reaction.key.remoteJid || message.key.remoteJid;
  if (!remoteJid) return null;
  return {
    key: { ...reaction.key, remoteJid },
    reaction: { ...reaction, key: message.key, text: reaction.text ?? "" },
  };
}
