import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LRUCache } from "lru-cache";
import { assertValidSessionId } from "@/lib/sessionId";

export interface ChatHandover {
  jid: string;
  requestedAt: number;
  remindAt: number;
  status: "needs_human" | "handling" | "resolved";
  resolvedAt?: number;
  lastHumanReplyAt?: number;
  lastInboundAt?: number;
  waitingSince?: number;
}

interface RoomWork {
  handovers: ChatHandover[];
  pins: Array<{ userId: string; jid: string }>;
}

const directory = join(process.cwd(), "data", "chat-room-work");
const cache = new LRUCache<string, RoomWork>({ max: 128 });
const MAX_HANDOVERS = 500;
const MAX_RESOLVED = 1_000;
const MAX_SESSION_PINS = 2_000;
const MAX_USER_PINS = 100;

export function isChatRoomJid(jid: string): boolean {
  return /^\d+(?:-\d+)?@(s\.whatsapp\.net|lid|g\.us)$/.test(jid);
}

function pathFor(sessionId: string): string {
  assertValidSessionId(sessionId);
  return join(directory, `${sessionId}.json`);
}

export function readChatRoomWork(sessionId: string): RoomWork {
  const cached = cache.get(sessionId);
  if (cached) return cached;
  let state: RoomWork;
  try {
    state = JSON.parse(readFileSync(pathFor(sessionId), "utf8")) as RoomWork;
    if (!Array.isArray(state?.handovers) || !Array.isArray(state?.pins)) throw new Error();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      // Do not treat unreadable state as permission to resume automation.
      throw new Error("Could not read chat room state");
    }
    state = { handovers: [], pins: [] };
  }
  cache.set(sessionId, state);
  return state;
}

// Synchronous, bounded read-modify-write. One gateway owns this directory.
function save(sessionId: string, state: RoomWork): void {
  const path = pathFor(sessionId);
  const temp = `${path}.tmp`;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
    renameSync(temp, path);
    cache.set(sessionId, state);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function chatHandoverStatus(sessionId: string, aliases: string[]) {
  let active: ChatHandover | undefined;
  let resolvedAt = 0;
  for (const entry of readChatRoomWork(sessionId).handovers) {
    if (!aliases.includes(entry.jid)) continue;
    if (entry.status === "resolved") resolvedAt = Math.max(resolvedAt, entry.resolvedAt ?? 0);
    else if (!active) active = entry;
    else {
      const newest: ChatHandover = entry.requestedAt > active.requestedAt ? entry : active;
      active = {
        ...newest,
        lastInboundAt: Math.max(active.lastInboundAt ?? 0, entry.lastInboundAt ?? 0),
        lastHumanReplyAt: Math.max(active.lastHumanReplyAt ?? 0, entry.lastHumanReplyAt ?? 0),
        waitingSince: firstTimestamp(active.waitingSince, entry.waitingSince),
      };
    }
  }
  return { active, resolvedAt };
}

export function requestChatHandover(
  sessionId: string,
  jid: string,
  aliases: string[],
  requestedAt: number,
  remindAt: number,
): ChatHandover {
  const state = readChatRoomWork(sessionId);
  const existing = chatHandoverStatus(sessionId, aliases).active;
  if (existing) return existing;
  if (state.handovers.filter((entry) => entry.status !== "resolved").length >= MAX_HANDOVERS) {
    throw new Error("Too many open handovers for this session");
  }
  const entry: ChatHandover = { jid, requestedAt, remindAt, status: "needs_human" };
  save(sessionId, { ...state, handovers: [...state.handovers, entry] });
  return entry;
}

function firstTimestamp(a?: number, b?: number): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

export function isHandoverClosingText(text: string): boolean {
  const words = text
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, "")
    .trim()
    .replace(/\s+/g, " ");
  return words === "terima kasih" || words === "makasih";
}

export function noteChatHandoverActivity(
  sessionId: string,
  aliases: string[],
  at: number,
  kind: "claim" | "human_reply" | "inbound",
  timestampPrecisionMs = 0,
): void {
  const state = readChatRoomWork(sessionId);
  let changed = false;
  const handovers = state.handovers.map((entry): ChatHandover => {
    if (
      entry.status === "resolved" ||
      !aliases.includes(entry.jid) ||
      entry.requestedAt > at + timestampPrecisionMs
    )
      return entry;
    const effectiveAt = Math.max(at, entry.requestedAt);
    if (kind === "inbound") {
      const replyAt = entry.lastHumanReplyAt ?? 0;
      // WhatsApp reports whole seconds. A customer message in the same
      // second as the latest staff reply is not proof the customer was answered.
      const inboundAt =
        replyAt <= at + timestampPrecisionMs ? Math.max(effectiveAt, replyAt) : effectiveAt;
      if (inboundAt <= (entry.lastInboundAt ?? 0)) return entry;
      changed = true;
      return {
        ...entry,
        lastInboundAt: inboundAt,
        waitingSince:
          replyAt && inboundAt >= replyAt ? (entry.waitingSince ?? inboundAt) : entry.waitingSince,
      };
    }
    if (
      entry.status === "handling" &&
      (kind === "claim" || effectiveAt <= (entry.lastHumanReplyAt ?? 0))
    )
      return entry;
    changed = true;
    if (kind === "claim") return { ...entry, status: "handling" };
    const latestInbound = entry.lastInboundAt ?? 0;
    const waitingSince =
      latestInbound >= effectiveAt
        ? Math.max(effectiveAt, entry.waitingSince ?? latestInbound)
        : undefined;
    return { ...entry, status: "handling", lastHumanReplyAt: effectiveAt, waitingSince };
  });
  if (!changed) return;
  const next = { ...state, handovers };
  // A failed inbound write must not let the timer close the old state in this process.
  if (kind === "inbound") cache.set(sessionId, next);
  save(sessionId, next);
}

export function handoverDeadlines(entry: ChatHandover, hours: number) {
  const replyAt = entry.lastHumanReplyAt ?? 0;
  const inboundAt = entry.lastInboundAt ?? 0;
  const waitingSince =
    replyAt && inboundAt >= replyAt
      ? Math.max(replyAt, entry.waitingSince ?? inboundAt)
      : undefined;
  const resumeMs = hours * 3_600_000;
  const reminderMs = resumeMs ? resumeMs / 2 : entry.remindAt - entry.requestedAt;
  const overdueAt =
    waitingSince !== undefined
      ? waitingSince + reminderMs
      : !replyAt
        ? entry.requestedAt + reminderMs
        : undefined;
  const autoResumeAt =
    resumeMs && entry.status === "handling" && replyAt
      ? (overdueAt ?? replyAt) + resumeMs
      : undefined;
  return { waitingSince, overdueAt, autoResumeAt };
}

export function resolveChatHandover(
  sessionId: string,
  aliases: string[],
  requestedAt: number,
): boolean {
  const state = readChatRoomWork(sessionId);
  const active = chatHandoverStatus(sessionId, aliases).active;
  if (!active || active.requestedAt !== requestedAt) return false;
  const remaining = state.handovers.filter((entry) => !aliases.includes(entry.jid));
  const resolved = remaining.filter((entry) => entry.status === "resolved");
  const open = remaining.filter((entry) => entry.status !== "resolved");
  const resolvedAt = Date.now();
  save(sessionId, {
    ...state,
    handovers: [
      ...open,
      ...resolved.slice(1 - MAX_RESOLVED),
      { ...active, status: "resolved", resolvedAt },
    ],
  });
  return true;
}

export function setChatRoomPin(
  sessionId: string,
  userId: string,
  jid: string,
  aliases: string[],
  pinned: boolean,
): void {
  const state = readChatRoomWork(sessionId);
  const pins = state.pins.filter(
    (entry) => entry.userId !== userId || !aliases.includes(entry.jid),
  );
  if (pinned) {
    if (
      pins.length >= MAX_SESSION_PINS ||
      pins.filter((entry) => entry.userId === userId).length >= MAX_USER_PINS
    ) {
      throw new Error("Chat pin limit reached");
    }
    pins.push({ userId, jid });
  } else if (pins.length === state.pins.length) {
    return;
  }
  save(sessionId, { ...state, pins });
}

export function deleteChatRoomWork(sessionId: string): void {
  rmSync(pathFor(sessionId), { force: true });
  cache.delete(sessionId);
}

export function resetChatRoomWorkCache(): void {
  cache.clear();
}
