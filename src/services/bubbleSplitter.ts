/**
 * Humanized multi-bubble reply splitter.
 *
 * Splits an AI reply into 1..N natural WhatsApp bubbles using either:
 *   1. An explicit `<<<SPLIT>>>` marker emitted by the model, or
 *   2. A safe paragraph-boundary fallback for long replies without markers
 *      (preserving bullet/numbered/price lists, short `:` lead-ins, and fenced
 *      code blocks so structured info is never torn apart).
 *
 * Bubble counts are optionally randomized organically around a configured
 * target (~X) so automated replies do not look mechanically uniform.
 *
 * Pure module with no Baileys runtime dependency.
 */
import type { AiMultiBubbleConfig } from "@/baileys/types";
import config from "@/config";

export const BUBBLE_SPLIT_MARKER = "<<<SPLIT>>>";
export const ABSOLUTE_MAX_BUBBLES = 6;

const MARKER_REGEX = /\s*<{2,3}\s*SPLIT\s*>{2,3}\s*/gi;
const BULLET_LINE_RE = /^\s*(?:[-*•▪▫–—]|\d+[.)])\s+/;
const PRICE_LINE_RE = /(?:^|\s)(?:rp\.?|idr|\$)\s*\d[\d.,]*/i;
const KV_LINE_RE = /^[^\n:]{1,40}:\s+\S+/;
const FENCE_RE = /^\s*```/;

export interface ResolvedMultiBubbleConfig {
  enabled: boolean;
  targetBubbles: number;
  randomize: boolean;
  delayMinMs: number;
  delayMaxMs: number;
  maxTotalDelayMs: number;
  fallbackMinChars: number;
  allowInGroups: boolean;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.round(num), min), max);
}

/** Merge per-session overrides over global env defaults and clamp bounds. */
export function resolveMultiBubbleConfig(
  override?: AiMultiBubbleConfig,
): ResolvedMultiBubbleConfig {
  const defaults = config.ai.multiBubble;
  const src = override ?? {};
  let delayMinMs = clampInt(src.delayMinMs, 300, 8000, defaults.delayMinMs);
  let delayMaxMs = clampInt(src.delayMaxMs, 300, 8000, defaults.delayMaxMs);
  if (delayMinMs > delayMaxMs) [delayMinMs, delayMaxMs] = [delayMaxMs, delayMinMs];

  return {
    enabled: src.enabled ?? defaults.enabled,
    targetBubbles: clampInt(src.targetBubbles, 2, ABSOLUTE_MAX_BUBBLES, defaults.targetBubbles),
    randomize: src.randomize ?? defaults.randomize,
    delayMinMs,
    delayMaxMs,
    maxTotalDelayMs: clampInt(src.maxTotalDelayMs, 1000, 15000, defaults.maxTotalDelayMs),
    fallbackMinChars: clampInt(src.fallbackMinChars, 80, 2000, defaults.fallbackMinChars),
    allowInGroups: src.allowInGroups ?? defaults.allowInGroups,
  };
}

/** True when multi-bubble splitting & delivery should run for this chat. */
export function isMultiBubbleActiveForChat(
  cfg: ResolvedMultiBubbleConfig,
  conversationId: string,
): boolean {
  return cfg.enabled && (!conversationId.endsWith("@g.us") || cfg.allowInGroups);
}

/** Strip any `<<<SPLIT>>>` markers and collapse extra blank lines. */
export function stripBubbleMarkers(text: string): string {
  return text
    .replace(MARKER_REGEX, "\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Prompt instruction appended when multi-bubble is active for a chat. */
export function buildMultiBubbleGuidance(cfg: ResolvedMultiBubbleConfig): string {
  const target = cfg.targetBubbles;
  const rangeHint = cfg.randomize
    ? `usually 1 to about ${target} bubbles (vary naturally depending on length — never force splits)`
    : `1 to ${target} bubbles`;
  return [
    "<response_format>",
    "WhatsApp message pacing:",
    "- Keep short or single-thought answers as ONE message without any split marker.",
    `- For longer answers with natural beats (e.g. opener/greeting -> main answer -> brief follow-up question), you may separate bubbles by putting ${BUBBLE_SPLIT_MARKER} on its own line (${rangeHint}).`,
    "- Never split in the middle of a price list, bullet list, numbered list, address, table, or code block.",
    `- Never explain or mention ${BUBBLE_SPLIT_MARKER} to the customer.`,
    "</response_format>",
  ].join("\n");
}

function isListOrPriceBlock(block: string): boolean {
  const lines = block
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  if (lines.every((line) => BULLET_LINE_RE.test(line))) return true;
  const bulletCount = lines.filter((line) => BULLET_LINE_RE.test(line)).length;
  if (bulletCount >= 2 && bulletCount >= lines.length * 0.5) return true;
  const priceCount = lines.filter((line) => PRICE_LINE_RE.test(line)).length;
  if (lines.length >= 2 && priceCount >= 2) return true;
  const kvCount = lines.filter((line) => KV_LINE_RE.test(line)).length;
  if (lines.length >= 2 && kvCount >= lines.length - 1 && kvCount >= 2) return true;
  return false;
}

function isLeadInHeader(block: string): boolean {
  const trimmed = block.trim();
  return (
    trimmed.length > 0 && trimmed.length <= 120 && trimmed.endsWith(":") && !trimmed.includes("```")
  );
}

/**
 * Split a reply on blank lines without breaking fenced code blocks,
 * bullet/numbered lists, price lists, or short lead-in headers ending with `:`.
 */
export function splitSafeParagraphs(text: string): string[] {
  const rawLines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence = false;

  const flush = () => {
    const joined = current.join("\n").trim();
    if (joined) blocks.push(joined);
    current = [];
  };

  for (const line of rawLines) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      current.push(line);
      continue;
    }
    if (!inFence && line.trim() === "") {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();

  if (blocks.length <= 1) return blocks;

  // Merge consecutive list/price blocks (e.g. `1. ...\n\n2. ...`).
  const grouped: string[] = [];
  for (const block of blocks) {
    const prev = grouped[grouped.length - 1];
    if (prev && isListOrPriceBlock(prev) && isListOrPriceBlock(block)) {
      grouped[grouped.length - 1] = `${prev}\n\n${block}`;
      continue;
    }
    grouped.push(block);
  }

  // Merge short lead-in headers (`Daftar harga:`) with the following list/price block.
  const merged: string[] = [];
  for (let i = 0; i < grouped.length; i += 1) {
    const block = grouped[i];
    const next = grouped[i + 1];
    if (next && isLeadInHeader(block) && isListOrPriceBlock(next)) {
      merged.push(`${block}\n\n${next}`);
      i += 1;
      continue;
    }
    merged.push(block);
  }

  return merged;
}

/**
 * Draw an organic bubble budget for the current turn.
 * When `randomize` is on, weights cluster around `targetBubbles` (~X),
 * occasionally sending fewer (X-1 or 1 for short text) or X+1 (capped at 6).
 */
export function pickTurnBubbleBudget(
  segmentCount: number,
  totalChars: number,
  cfg: ResolvedMultiBubbleConfig,
  rng: () => number = Math.random,
): number {
  if (segmentCount <= 1) return 1;
  if (!cfg.randomize) return Math.min(segmentCount, cfg.targetBubbles);

  const minAllowed = totalChars < 280 ? 1 : Math.min(2, segmentCount);
  const maxAllowed = Math.min(segmentCount, Math.min(cfg.targetBubbles + 1, ABSOLUTE_MAX_BUBBLES));
  if (minAllowed >= maxAllowed) return maxAllowed;

  const candidates: Array<{ value: number; weight: number }> = [];
  let totalWeight = 0;
  for (let k = minAllowed; k <= maxAllowed; k += 1) {
    let weight = 1.5;
    if (k === cfg.targetBubbles) weight = 4;
    else if (k === cfg.targetBubbles - 1) weight = 3.5;
    else if (k === cfg.targetBubbles + 1) weight = 2;
    candidates.push({ value: k, weight });
    totalWeight += weight;
  }

  const raw = Math.min(Math.max(rng(), 0), 0.999999) * totalWeight;
  let acc = 0;
  for (const candidate of candidates) {
    acc += candidate.weight;
    if (raw < acc) return candidate.value;
  }
  return candidates[candidates.length - 1]?.value ?? Math.min(segmentCount, cfg.targetBubbles);
}

/** Repeatedly merge the shortest adjacent pair until `segments.length <= budget`. */
export function mergeSegmentsToBudget(segments: string[], budget: number): string[] {
  const out = [...segments];
  const target = Math.max(1, budget);
  while (out.length > target) {
    let bestIdx = 0;
    let bestLen = Number.POSITIVE_INFINITY;
    for (let i = 0; i < out.length - 1; i += 1) {
      const pairLen = out[i].length + out[i + 1].length;
      if (pairLen < bestLen) {
        bestLen = pairLen;
        bestIdx = i;
      }
    }
    out.splice(bestIdx, 2, `${out[bestIdx]}\n\n${out[bestIdx + 1]}`);
  }
  return out;
}

/** Split an AI reply into ordered WhatsApp bubbles. */
export function splitReplyIntoBubbles(
  text: string,
  cfg: ResolvedMultiBubbleConfig,
  options?: { isGroup?: boolean; rng?: () => number },
): string[] {
  const raw = String(text ?? "").trim();
  if (!raw) return [];

  if (!cfg.enabled || (options?.isGroup && !cfg.allowInGroups)) {
    const cleaned = stripBubbleMarkers(raw);
    return cleaned ? [cleaned] : [];
  }

  MARKER_REGEX.lastIndex = 0;
  let segments: string[];
  if (MARKER_REGEX.test(raw)) {
    MARKER_REGEX.lastIndex = 0;
    segments = raw
      .split(MARKER_REGEX)
      .map((part) => part.trim())
      .filter(Boolean);
  } else if (raw.length >= cfg.fallbackMinChars) {
    segments = splitSafeParagraphs(raw);
  } else {
    segments = [raw];
  }

  if (segments.length === 0) return [];

  const totalChars = segments.reduce((sum, seg) => sum + seg.length, 0);
  const budget = pickTurnBubbleBudget(segments.length, totalChars, cfg, options?.rng);
  const merged = mergeSegmentsToBudget(segments, budget);

  return merged.map(stripBubbleMarkers).filter(Boolean);
}
