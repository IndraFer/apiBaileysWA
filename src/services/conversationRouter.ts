/**
 * Per-conversation batching and human-pause state for the AI agent.
 *
 * Two behaviours, both timer-driven (never polled):
 *
 * 1. Debounce — inbound texts are collected and forwarded once the chat has
 *    been idle for `batchIdleMs`, capped by `batchMaxWaitMs` from the first
 *    message and by `maxBatchMessages`. A new message resets the idle timer.
 * 2. Human pause — the gateway drops pending work for the conversation and
 *    does not enqueue inbound messages received during the pause.
 *
 * There is exactly one armed timer per conversation. `epoch` invalidates timers
 * from a previous state, so a stale callback can never fire a reply.
 */
import type { WAMessage } from "@whiskeysockets/baileys";
import type { AgentReplyResult } from "@/services/aiAgent";
import type { ResolvedRouting } from "@/services/routing";

/** Minimal logger surface used by the router. */
export interface RouterLogger {
  debug: (message: string, ...args: unknown[]) => void;
  info: (message: string, ...args: unknown[]) => void;
  warn: (message: string, ...args: unknown[]) => void;
}

export interface RouterGeneration {
  ok: boolean;
  text?: string | null;
  error?: string;
}

export interface ConversationRouterOptions {
  sessionId: string;
  /** Routing config resolved at call time (config may change at runtime). */
  getRouting: () => ResolvedRouting;
  /** True when the AI may answer right now (enabled, window open, configured). */
  isAiEligible: () => boolean;
  /** Generate a reply for the accumulated texts. */
  generateReply: (input: {
    conversationId: string;
    texts: string[];
    /** Image messages from this batch, for opt-in vision. */
    media?: WAMessage[];
    /** Author of the last message; used for group participant memory. */
    participant?: string;
  }) => Promise<RouterGeneration | AgentReplyResult>;
  /** Deliver a generated text back to the chat. */
  deliver: (conversationId: string, text: string, lastMessage: WAMessage) => Promise<void>;
  /** Called when generation fails, so the caller can send the static fallback. */
  onFailure?: (conversationId: string, lastMessage: WAMessage) => Promise<void>;
  /** Called when a follow-up message enters the queue while a turn is flushing. */
  onFollowUp?: (conversationId: string) => void;
  logger: RouterLogger;
}

interface ConversationState {
  texts: string[];
  media: WAMessage[];
  lastMessage: WAMessage | null;
  firstAt: number;
  lastEnqueuedAt: number;
  /** Idle window drawn for the current batch, so the gap is not always the same. */
  idleMs: number;
  pausedUntil: number;
  /** While set, inbound messages are ignored (abuse control). */
  mutedUntil: number;
  timer: ReturnType<typeof setTimeout> | null;
  epoch: number;
  flushing: boolean;
  flushDue: boolean;
}

/**
 * A fixed idle window is a fingerprint: every message would be answered exactly N
 * seconds later. Draw the target from ±25% of the configured value instead.
 */
function humanIdleMs(baseMs: number): number {
  const base = Math.max(0, baseMs);
  if (base === 0) return 0;
  const lo = base * 0.75;
  const hi = base * 1.25;
  return Math.round(lo + Math.random() * (hi - lo));
}

export class ConversationRouter {
  private readonly options: ConversationRouterOptions;
  private readonly conversations = new Map<string, ConversationState>();

  constructor(options: ConversationRouterOptions) {
    this.options = options;
  }

  /** Queue inbound texts (and image messages for vision) for a conversation. */
  enqueue(
    conversationId: string,
    texts: string[],
    lastMessage: WAMessage,
    media: WAMessage[] = [],
  ): void {
    if (texts.length === 0) return;
    const routing = this.options.getRouting();
    const state = this.ensure(conversationId);
    const now = Date.now();

    // Muted: ignore everything until the mute expires. Nothing is queued, so
    // no backlog is answered later — a fresh message after the mute resumes.
    if (state.mutedUntil > now) {
      this.options.logger.debug(
        "[%s] Dropping message for %s during mute",
        this.options.sessionId,
        conversationId,
      );
      return;
    }

    state.texts.push(...texts);
    state.media.push(...media);
    state.lastMessage = lastMessage;
    state.lastEnqueuedAt = now;
    if (state.firstAt === 0) {
      state.firstAt = now;
      state.idleMs = humanIdleMs(routing.batchIdleMs);
    }
    if (state.texts.length > routing.maxBatchMessages) {
      state.texts = state.texts.slice(-routing.maxBatchMessages);
    }
    if (state.media.length > 2) {
      state.media = state.media.slice(-2);
    }

    if (state.flushing) {
      this.options.onFollowUp?.(conversationId);
    }

    if (state.pausedUntil > now) {
      this.arm(conversationId, state.pausedUntil);
      return;
    }

    // Idle debounce, but never beyond batchMaxWaitMs from the first message.
    const idleTarget = now + (state.idleMs || routing.batchIdleMs);
    const hardTarget = state.firstAt + routing.batchMaxWaitMs;
    this.arm(conversationId, Math.min(idleTarget, hardTarget));

    if (state.texts.length >= routing.maxBatchMessages) {
      if (state.flushing) {
        if (state.timer) {
          clearTimeout(state.timer);
          state.timer = null;
        }
        state.flushDue = true;
      } else {
        void this.flush(conversationId);
      }
    }
  }

  /**
   * Keep the conversation human-owned until `until` (absolute epoch ms).
   * A shorter/older deadline never shortens an active pause.
   */
  pause(conversationId: string, until: number, reason = "human_active"): void {
    const state = this.ensure(conversationId);
    if (until <= state.pausedUntil) return;
    state.pausedUntil = until;
    state.epoch += 1;
    this.options.logger.info(
      "[%s] AI paused for %s until %s (%s)",
      this.options.sessionId,
      conversationId,
      new Date(until).toISOString(),
      reason,
    );
    if (state.texts.length > 0) this.arm(conversationId, state.pausedUntil);
  }

  /** True while the conversation is human-owned. */
  isPaused(conversationId: string): boolean {
    const state = this.conversations.get(conversationId);
    return Boolean(state && state.pausedUntil > Date.now());
  }

  /**
   * Ignore every inbound message for this conversation until `until`. Pending
   * texts are discarded: a human/abuser already saw them, and answering them
   * after the mute would be a stale reply. A new message afterwards resumes
   * normal handling.
   */
  mute(conversationId: string, until: number): void {
    const state = this.ensure(conversationId);
    state.mutedUntil = Math.max(state.mutedUntil, until);
    state.texts = [];
    state.media = [];
    state.firstAt = 0;
    state.lastEnqueuedAt = 0;
    state.flushDue = false;
    state.epoch += 1;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    this.options.logger.warn(
      "[%s] Muted %s until %s",
      this.options.sessionId,
      conversationId,
      new Date(state.mutedUntil).toISOString(),
    );
  }

  /** True while the conversation is muted. */
  isMuted(conversationId: string): boolean {
    const state = this.conversations.get(conversationId);
    return Boolean(state && state.mutedUntil > Date.now());
  }

  /** True when follow-up inbound messages are queued waiting to be flushed. */
  hasPending(conversationId: string): boolean {
    const state = this.conversations.get(conversationId);
    return Boolean(state && state.texts.length > 0);
  }

  /** Conversations with queued texts waiting for the debounce to flush. */
  pendingCount(): number {
    let pending = 0;
    for (const state of this.conversations.values()) {
      if (state.texts.length > 0 || state.flushing) pending += 1;
    }
    return pending;
  }

  /** Active pause deadline for a conversation, or 0. */
  pausedUntilFor(conversationId: string): number {
    const state = this.conversations.get(conversationId);
    if (!state) return 0;
    return state.pausedUntil > Date.now() ? state.pausedUntil : 0;
  }

  /** Release a human pause so the AI answers this conversation again. */
  resume(conversationId: string): void {
    const state = this.conversations.get(conversationId);
    if (!state) return;
    state.pausedUntil = 0;
    state.epoch += 1;
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    if (state.texts.length > 0) {
      const routing = this.options.getRouting();
      state.idleMs = humanIdleMs(routing.batchIdleMs);
      this.arm(conversationId, Date.now() + state.idleMs);
    } else if (state.mutedUntil > Date.now()) {
      this.arm(conversationId, state.mutedUntil);
    } else if (!state.flushing) {
      this.conversations.delete(conversationId);
    }
  }

  /**
   * Discard queued work for one conversation but keep the pause deadline.
   * Used when a human takes over: the messages already queued must not be
   * answered later, once the pause expires.
   */
  dropPending(conversationId: string): void {
    const state = this.conversations.get(conversationId);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.texts = [];
    state.media = [];
    state.lastMessage = null;
    state.firstAt = 0;
    state.lastEnqueuedAt = 0;
    state.flushDue = false;
    state.epoch += 1;
    const expiresAt = Math.max(state.pausedUntil, state.mutedUntil);
    if (expiresAt > Date.now()) this.arm(conversationId, expiresAt);
  }

  /** Drop all timers and pending state (session shutdown). */
  dispose(): void {
    for (const state of this.conversations.values()) {
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
      state.texts = [];
      state.media = [];
      state.lastEnqueuedAt = 0;
      state.flushDue = false;
    }
    this.conversations.clear();
  }

  private ensure(conversationId: string): ConversationState {
    const existing = this.conversations.get(conversationId);
    if (existing) return existing;
    const created: ConversationState = {
      texts: [],
      media: [],
      lastMessage: null,
      firstAt: 0,
      lastEnqueuedAt: 0,
      idleMs: 0,
      pausedUntil: 0,
      mutedUntil: 0,
      timer: null,
      epoch: 0,
      flushing: false,
      flushDue: false,
    };
    this.conversations.set(conversationId, created);
    return created;
  }

  /** Arm (or re-arm) the single timer for this conversation. */
  private arm(conversationId: string, at: number): void {
    const state = this.ensure(conversationId);
    if (state.timer) clearTimeout(state.timer);
    const epoch = state.epoch;
    const delay = Math.max(0, at - Date.now());
    state.timer = setTimeout(() => {
      state.timer = null;
      if (epoch !== state.epoch) return; // stale timer
      const routing = this.options.getRouting();
      const now = Date.now();
      if (state.pausedUntil > now) {
        this.arm(conversationId, state.pausedUntil);
        return;
      }
      const idleWindow = state.idleMs || routing.batchIdleMs;
      if (state.firstAt > 0 && now < state.firstAt + idleWindow) {
        // A message arrived after the timer was armed: wait for the idle gap.
        this.arm(conversationId, state.firstAt + idleWindow);
        return;
      }
      if (state.flushing) {
        state.flushDue = true;
        return;
      }
      void this.flush(conversationId);
    }, delay);
    // Do not keep the process alive because of a pending reply timer.
    if (typeof state.timer === "object" && "unref" in state.timer) state.timer.unref();
  }

  private async flush(conversationId: string): Promise<void> {
    const state = this.conversations.get(conversationId);
    if (!state || state.flushing) return;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (state.texts.length === 0) {
      const expiresAt = Math.max(state.pausedUntil, state.mutedUntil);
      if (expiresAt > Date.now()) this.arm(conversationId, expiresAt);
      else this.conversations.delete(conversationId);
      return;
    }
    if (state.pausedUntil > Date.now()) {
      this.arm(conversationId, state.pausedUntil);
      return;
    }
    if (!this.options.isAiEligible()) {
      this.options.logger.debug(
        "[%s] AI not eligible for %s — dropping %d pending message(s)",
        this.options.sessionId,
        conversationId,
        state.texts.length,
      );
      state.texts = [];
      state.media = [];
      state.firstAt = 0;
      state.idleMs = 0;
      return;
    }

    state.flushing = true;
    const texts = [...state.texts];
    const media = [...state.media];
    const lastMessage = state.lastMessage;
    state.texts = [];
    state.media = [];
    state.firstAt = 0;
    state.lastEnqueuedAt = 0;
    state.idleMs = 0;
    state.flushDue = false;

    try {
      const result = await this.options.generateReply({
        conversationId,
        texts,
        media,
        participant: lastMessage?.key.participant ?? undefined,
      });
      // A human may have taken over while the model was working. Every
      // automated reply is stale from that moment, so check before both the
      // fallback path and the delivery path.
      if (state.pausedUntil > Date.now()) {
        this.options.logger.debug(
          "[%s] AI reply for %s discarded: conversation is human-owned",
          this.options.sessionId,
          conversationId,
        );
        return;
      }

      if (!result.ok) {
        this.options.logger.warn(
          "[%s] AI reply failed for %s: %s",
          this.options.sessionId,
          conversationId,
          result.error ?? "unknown error",
        );
        if (this.options.onFailure && lastMessage) {
          try {
            await this.options.onFailure(conversationId, lastMessage);
          } catch (error) {
            this.options.logger.warn(
              "[%s] Fallback delivery failed for %s: %s",
              this.options.sessionId,
              conversationId,
              error instanceof Error ? error.message : String(error),
            );
          }
        }
        return;
      }
      const text = result.text?.trim();
      if (!text) return; // dispatched elsewhere (webhook driver) or empty
      if (lastMessage) await this.options.deliver(conversationId, text, lastMessage);
    } catch (error) {
      this.options.logger.warn(
        "[%s] AI delivery failed for %s: %s",
        this.options.sessionId,
        conversationId,
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      state.flushing = false;
      if (state.texts.length > 0) {
        const now = Date.now();
        if (state.pausedUntil > now) {
          this.arm(conversationId, state.pausedUntil);
        } else if (state.flushDue || !state.timer) {
          state.flushDue = false;
          const routing = this.options.getRouting();
          const idleWindow = state.idleMs || routing.batchIdleMs;
          const idleTarget = (state.lastEnqueuedAt || state.firstAt || now) + idleWindow;
          const hardTarget = (state.firstAt || now) + routing.batchMaxWaitMs;
          const target = Math.min(idleTarget, hardTarget);
          if (now >= target || state.texts.length >= routing.maxBatchMessages) {
            void this.flush(conversationId);
          } else {
            this.arm(conversationId, target);
          }
        }
      } else if (Math.max(state.pausedUntil, state.mutedUntil) <= Date.now()) {
        if (state.timer) clearTimeout(state.timer);
        state.timer = null;
        this.conversations.delete(conversationId);
      }
    }
  }
}
