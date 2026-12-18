import { afterEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import type { BaileysEventMap, ConnectionState, WAMessage } from "@whiskeysockets/baileys";
import { sign } from "hono/jwt";
import { BaileysConnection } from "@/baileys/connection";
import connectionManager from "@/baileys/connectionManager";
import type { SessionOptions } from "@/baileys/types";
import config from "@/config";
import dashboardApi from "@/dashboard/api";
import agentRoutes from "@/routes/agent";
import chatRoutes from "@/routes/chat";
import type { ResolvedSendMessageConfig } from "@/services/aiSendTool";
import { deleteChatRoomWork, resetChatRoomWorkCache } from "@/services/chatRoomWork";
import type { ConversationRouter, RouterGeneration } from "@/services/conversationRouter";
import { clearTakeover } from "@/services/manualTakeover";

const phone = "628111001001@s.whatsapp.net";
const lid = "901001001@lid";
const other = "628111001002@s.whatsapp.net";
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const restore of cleanup.splice(0).reverse()) await restore();
});

async function fixture(options: Partial<SessionOptions> = {}, webhookFailed = false) {
  const id = `takeover_test_${randomUUID()}`;
  const agentUrl = config.ai.agentUrl;
  config.ai.agentUrl = "https://example.invalid/agent";
  cleanup.push(() => { config.ai.agentUrl = agentUrl; });
  const session = new BaileysConnection(id, {
    autoReadMessages: false,
    autoMarkOnline: false,
    simulateTyping: false,
    autoReply: { enabled: true, message: "Static reply", type: "always", policy: "both" },
    routing: { batchIdleMs: 60_000, batchMaxWaitMs: 60_000, maxBatchMessages: 10 },
    ai: { enabled: false },
    ...options,
  });
  const sent: string[] = [];
  const socket = {
    destroy: async () => {},
    presenceSubscribe: async (_jid: string) => {},
    sendMessage: async (jid: string, _message?: unknown, options?: { messageId?: string }) => {
      sent.push(jid);
      return { key: { id: options?.messageId ?? randomUUID() } };
    },
  };
  const inbound = session as unknown as {
    _isConnected: boolean;
    aiRouter: ConversationRouter;
    socket: typeof socket;
    generateAiReply: (input: {
      conversationId: string;
      texts: string[];
    }) => Promise<RouterGeneration>;
    sendToWebhook: () => Promise<string>;
    humanizeReadStep: () => Promise<void>;
    sweepHandovers: () => void;
    handleConnectionUpdate: (update: Partial<ConnectionState>) => Promise<void>;
    handleMessagesUpsert: (payload: BaileysEventMap["messages.upsert"]) => Promise<void>;
    runAiSendTool: (
      payload: { receiver?: string; text: string },
      jid: string,
      settings: ResolvedSendMessageConfig,
    ) => Promise<{ ok: boolean }>;
  };
  inbound.socket = socket;
  inbound._isConnected = true;
  const webhook = spyOn(inbound, "sendToWebhook").mockResolvedValue(
    webhookFailed ? "failed" : "success",
  );
  spyOn(inbound, "humanizeReadStep").mockResolvedValue(undefined);
  session.getStore().registerLidMapping(lid, phone);
  const lookup = spyOn(connectionManager, "getSession").mockReturnValue(session);
  cleanup.push(async () => {
    lookup.mockRestore();
    session.markDeleted();
    await session.destroy();
    for (const jid of [phone, lid, other]) clearTakeover(id, jid);
    rmSync(`sessions/md_${id}`, { recursive: true, force: true });
    deleteChatRoomWork(id);
  });
  const token = await sign(
    { sub: "operator", username: "operator", role: "admin" },
    config.dashboard.jwtSecret,
  );
  const dashboard = (path = "", init: RequestInit = {}) =>
    dashboardApi.request(`/sessions/${id}/chats${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...init.headers },
    });
  const takeover = async (method = "POST") => {
    const response = await dashboardApi.request(`/sessions/${id}/chats/${phone}/takeover`, {
      method,
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
  };
  const receive = (...messages: WAMessage[]) =>
    inbound.handleMessagesUpsert({ type: "notify", messages });
  const tool = (origin: string, receiver: string) =>
    inbound.runAiSendTool({ receiver, text: "AI tool reply" }, origin, {
      enabled: true,
      scope: "allowlist",
      allowlist: [lid, other],
      maxPerHour: 10,
    });
  const dashboardReply = (receiver: string) =>
    dashboardApi.request(`/sessions/${id}/chats/send-text`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ receiver, text: "Operator reply" }),
    });
  const generate = spyOn(inbound, "generateAiReply").mockResolvedValue({
    ok: true,
    text: "AI reply",
  });
  // Drive the real debounce flush without waiting for its wall-clock timer.
  const flush = (jid: string) =>
    (inbound.aiRouter as unknown as { flush: (jid: string) => Promise<void> }).flush(jid);
  return {
    id,
    session,
    sent,
    webhook,
    socket,
    takeover,
    receive,
    tool,
    dashboardReply,
    dashboard,
    sweep: () => inbound.sweepHandovers(),
    finishSync: () => inbound.handleConnectionUpdate({ receivedPendingNotifications: true }),
    generate,
    flush,
  };
}

function message(
  jid: string,
  content: WAMessage["message"] = { conversation: "Hello" },
): WAMessage {
  return { key: { id: randomUUID(), remoteJid: jid, fromMe: false }, message: content };
}

test.each([false, true])(
  "reaction does not trigger static or AI replies (AI=%s)",
  async (enabled) => {
    const f = await fixture({ ...routingOptions, ai: { ...routingOptions.ai, enabled } }, true);
    const reaction = message(phone, {
      reactionMessage: { key: { id: "original", remoteJid: phone }, text: "👍" },
    });
    const encrypted = message(phone, {
      encReactionMessage: { targetMessageKey: { id: "original", remoteJid: phone } },
    });
    await f.receive(reaction, encrypted);
    expect(f.sent).toEqual([]);
    expect(f.session.aiPending).toBe(0);
    expect(f.generate).not.toHaveBeenCalled();
    await f.receive(reaction, message(other));
    if (enabled) {
      expect(f.session.aiPending).toBe(1);
      await f.flush(other);
      expect(f.generate).toHaveBeenCalledTimes(1);
    }
    expect(f.sent).toEqual([other]);
  },
);

const humanIdleMs = 15 * 60_000;
const handoffPauseMs = 7 * 60_000;
const routingOptions: Partial<SessionOptions> = {
  ai: {
    enabled: true,
    mode: "always",
    driver: "webhook",
    agentUrl: "https://example.invalid/agent",
    model: "fixture",
  },
  routing: {
    batchIdleMs: 60_000,
    batchMaxWaitMs: 60_000,
    maxBatchMessages: 10,
    humanIdleMs,
    handoffPauseMs,
  },
};

function fakeClock() {
  const start = Math.floor(Date.now() / 1_000) * 1_000;
  const clock = spyOn(Date, "now").mockReturnValue(start);
  cleanup.push(() => clock.mockRestore());
  return { start, advance: (ms: number) => clock.mockReturnValue(start + ms) };
}

function operatorMessage(jid: string): WAMessage {
  const manual = message(jid, { conversation: "Operator on phone or Web" });
  manual.key.fromMe = true;
  manual.messageTimestamp = Math.floor(Date.now() / 1_000);
  return manual;
}

test("a phone or Web reply drops the pending batch and renews human idle from the latest reply", async () => {
  const f = await fixture(routingOptions);
  const clock = fakeClock();
  await f.receive(message(lid));
  expect(f.session.aiPending).toBe(1);
  await f.receive(operatorMessage(phone));
  expect(f.session.humanOwnedUntil(lid)).toBe(clock.start + humanIdleMs);
  expect(f.session.aiPending).toBe(0);
  const later = 5 * 60_000;
  clock.advance(later);
  await f.receive(operatorMessage(lid));
  expect(f.session.humanOwnedUntil(phone)).toBe(clock.start + later + humanIdleMs);
  clock.advance(later + humanIdleMs - 1);
  await f.receive(message(lid, { conversation: "During hold" }));
  expect(f.session.aiPending).toBe(0);
  clock.advance(later + humanIdleMs);
  await f.flush(lid);
  expect(f.generate).not.toHaveBeenCalled();
  await f.receive(message(lid, { conversation: "Fresh after hold" }));
  await f.flush(lid);
  expect(f.generate.mock.calls.map(([input]) => input.texts)).toEqual([["Fresh after hold"]]);
  expect(f.sent).toEqual([lid]);
});

test("a phone reply while AI generation is in flight blocks delivery and failure fallback", async () => {
  const f = await fixture(routingOptions);
  for (const result of [
    { ok: true, text: "AI reply" },
    { ok: false, error: "Model failed" },
  ]) {
    const clock = fakeClock();
    const started = Promise.withResolvers<void>();
    const model = Promise.withResolvers<RouterGeneration>();
    f.generate.mockImplementationOnce(() => {
      started.resolve();
      return model.promise;
    });
    await f.receive(message(lid));
    const job = f.flush(lid);
    try {
      await started.promise;
      await f.receive(operatorMessage(phone));
    } finally {
      model.resolve(result);
      await job;
    }
    expect(f.sent).toEqual([]);
    clock.advance(humanIdleMs);
  }
});

test("expiry does not revive an AI generation superseded by a manual reply", async () => {
  const f = await fixture(routingOptions);
  const clock = fakeClock();
  const started = Promise.withResolvers<void>();
  const model = Promise.withResolvers<RouterGeneration>();
  f.generate.mockImplementationOnce(() => {
    started.resolve();
    return model.promise;
  });
  await f.receive(message(lid));
  const job = f.flush(lid);
  try {
    await started.promise;
    await f.receive(operatorMessage(phone));
    await job;
    clock.advance(humanIdleMs);
    expect(f.sent).toEqual([]);
    await f.receive(message(lid));
    await f.flush(lid);
    expect(f.sent).toEqual([lid]);
  } finally {
    model.resolve({ ok: true, text: "Stale model response" });
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(f.sent).toEqual([lid]);
});

test("history recovery honors a recent phone reply under the other room address", async () => {
  const f = await fixture(routingOptions);
  const clock = fakeClock();
  const reply = operatorMessage(phone);
  f.session.getStore().messages.set(phone, new Map([[reply.key.id ?? "", reply]]));
  await f.receive(message(lid));
  expect(f.session.humanOwnedUntil(lid)).toBe(clock.start + humanIdleMs);
  expect(f.session.aiPending).toBe(0);
  expect(f.sent).toEqual([]);
});

test("dashboard reply suppresses both addresses before routing, without answering a late webhook backlog", async () => {
  const f = await fixture(routingOptions);
  const clock = fakeClock();
  await f.receive(message(lid));
  const reply = await f.dashboardReply(phone);
  expect(reply.status).toBe(200);
  expect((await reply.json()).data.pausedUntil).toBe(clock.start + humanIdleMs);
  expect(f.session.aiPending).toBe(0);
  await f.receive(message(phone), message(lid, { locationMessage: {} }));
  expect(f.session.aiPending).toBe(0);
  expect(f.sent).toEqual([phone]);

  const webhook = Promise.withResolvers<string>();
  f.webhook.mockReturnValueOnce(webhook.promise);
  const late = f.receive(message(lid, { conversation: "Received during hold" }));
  clock.advance(humanIdleMs);
  webhook.resolve("failed");
  await late;
  await f.flush(phone);
  await f.flush(lid);
  expect(f.generate).not.toHaveBeenCalled();
  expect(f.sent).toEqual([phone]);
});

test("an API send echo does not trigger the human idle timer even before the send returns", async () => {
  const f = await fixture(routingOptions);
  const transport = spyOn(f.socket, "sendMessage").mockImplementation(
    async (jid, _message, options) => {
      const echo = operatorMessage(jid);
      echo.key.id = options?.messageId ?? randomUUID();
      await f.receive(echo);
      return { key: { id: echo.key.id } };
    },
  );
  await f.session.sendMessage(phone, { text: "Transactional send" });
  expect(transport).toHaveBeenCalledTimes(1);
  expect(f.session.humanOwnedUntil(lid)).toBe(0);
  await f.receive(message(lid));
  expect(f.session.aiPending).toBe(1);
});

test("handover survives the reminder and a reload, requires resolution, and does not replay old work", async () => {
  const f = await fixture(routingOptions);
  const clock = fakeClock();
  const enabled = spyOn(connectionManager, "hasSession").mockReturnValue(true);
  const globalToken = config.auth.globalToken;
  config.auth.globalToken = "fixture-handoff-token";
  cleanup.push(() => {
    enabled.mockRestore();
    config.auth.globalToken = globalToken;
  });
  const handoff = (pauseMinutes?: number) =>
    chatRoutes.request(`/${f.id}/handoff`, {
      method: "POST",
      headers: {
        Authorization: "Bearer fixture-handoff-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ conversationId: "628111001001", pauseMinutes }),
    });
  await f.receive(message(lid));
  expect(f.session.aiPending).toBe(1);
  const result = await handoff();
  expect(result.status).toBe(200);
  expect((await result.json()).data).toMatchObject({
    pausedUntil: null,
    remindAt: clock.start + handoffPauseMs,
  });
  const roomStatus = async () => (await (await f.dashboard()).json()).roomState[phone]?.handover;
  expect(await roomStatus()).toMatchObject({
    status: "needs_human",
    requestedAt: clock.start,
    overdueAt: clock.start + handoffPauseMs,
  });
  expect((await roomStatus()).autoResumeAt).toBeUndefined();
  expect(f.session.aiPending).toBe(0);
  await f.receive(message(lid, { locationMessage: {} }));
  expect(f.sent).toEqual([]);
  clock.advance(handoffPauseMs);
  resetChatRoomWorkCache();
  expect(await roomStatus()).toMatchObject({ status: "needs_human", requestedAt: clock.start });
  expect((await (await handoff(3)).json()).data.remindAt).toBe(clock.start + handoffPauseMs);
  spyOn(f.socket, "sendMessage").mockRejectedValueOnce(new Error("Fixture delivery failed"));
  expect((await f.dashboardReply(lid)).status).toBe(500);
  expect((await roomStatus()).status).toBe("needs_human");
  expect((await f.dashboardReply(lid)).status).toBe(200);
  expect((await roomStatus()).status).toBe("handling");

  const lateWebhook = Promise.withResolvers<string>();
  f.webhook.mockReturnValueOnce(lateWebhook.promise);
  const late = f.receive(message(lid, { conversation: "Received before resolution" }));
  const resolve = (requestedAt: number) =>
    f.dashboard(`/${lid}/handover/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestedAt }),
    });
  expect((await resolve(clock.start - 1)).status).toBe(409);
  expect((await resolve(clock.start)).status).toBe(200);
  lateWebhook.resolve("failed");
  await late;
  await f.flush(lid);
  expect(await roomStatus()).toBeUndefined();
  expect(f.generate).not.toHaveBeenCalled();
  expect(f.sent).toEqual([lid]);
  expect(() => f.session.assertAgentTurnAllowed(phone, clock.start)).toThrow();
  clock.advance(handoffPauseMs + 1_000);
  expect(() => f.session.assertAgentTurnAllowed(phone, Date.now())).not.toThrow();
  const delayed = message(lid, { conversation: "Stamped in the resolution second" });
  delayed.messageTimestamp = (clock.start + handoffPauseMs) / 1000;
  await f.receive(delayed);
  await f.flush(lid);
  expect(f.generate).not.toHaveBeenCalled();
  await f.receive(message(lid, { conversation: "Fresh after handover" }));
  await f.flush(lid);
  expect(f.generate.mock.calls.map(([input]) => input.texts)).toEqual([["Fresh after handover"]]);
});

test("opt-in auto-resume waits through the overdue grace period without sliding for new messages", async () => {
  const f = await fixture({
    ...routingOptions,
    routing: { ...routingOptions.routing, handoverAutoResumeHours: 3 },
  });
  const clock = fakeClock();
  const threeHours = 3 * 3_600_000;
  const state = async () => (await (await f.dashboard()).json()).roomState[phone]?.handover;
  const requested = f.session.requestHandover(phone);
  expect(
    (
      await f.dashboard(`/${lid}/handover/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestedAt: requested.requestedAt }),
      })
    ).status,
  ).toBe(200);
  clock.advance(threeHours + 1000);
  f.sweep();
  expect(await state()).toMatchObject({
    status: "handling",
    overdueAt: clock.start + threeHours / 2,
  });
  expect((await state()).autoResumeAt).toBeUndefined();
  await f.receive(operatorMessage(lid));
  expect((await state()).lastHumanReplyAt).toBeUndefined(); // A reconnect can replay past own sends.
  await f.finishSync();
  await f.receive(operatorMessage(lid));
  expect((await state()).lastHumanReplyAt).toBe(Date.now());
  const firstQuestion = threeHours + 2000;
  clock.advance(firstQuestion);
  await f.receive(message(lid, { conversation: "Terima kasih!" }));
  expect((await state()).waitingSince).toBeUndefined();
  await f.receive(message(lid, { conversation: "Terima kasih, tapi paket saya belum sampai." }));
  expect(await state()).toMatchObject({
    waitingSince: clock.start + firstQuestion,
    overdueAt: clock.start + firstQuestion + threeHours / 2,
    autoResumeAt: clock.start + firstQuestion + threeHours / 2 + threeHours,
  });
  const due = firstQuestion + threeHours / 2 + threeHours;
  clock.advance(due - 1000);
  await f.receive(message(lid));
  resetChatRoomWorkCache();
  f.sweep();
  expect((await state()).waitingSince).toBe(clock.start + firstQuestion);
  clock.advance(due);
  f.sweep();
  expect(await state()).toBeUndefined();
  expect(f.generate).not.toHaveBeenCalled();
  expect(f.sent).toEqual([]);
});

test("staff reply resets the waiting clock; exact closing phrases do not reset it", async () => {
  const f = await fixture({
    ...routingOptions,
    routing: { ...routingOptions.routing, handoverAutoResumeHours: 3 },
  });
  const clock = fakeClock();
  const threeHours = 3 * 3_600_000;
  await f.finishSync();
  f.session.requestHandover(phone);
  await f.receive(operatorMessage(lid));
  clock.advance(1000);
  await f.receive(message(lid));
  clock.advance(2000);
  await f.receive(operatorMessage(lid));
  clock.advance(3000);
  await f.receive(message(lid, { extendedTextMessage: { text: "  MAKASIH!! " } }));
  const state = (await (await f.dashboard()).json()).roomState[phone].handover;
  expect(state.waitingSince).toBeUndefined();
  expect(state.autoResumeAt).toBe(clock.start + 2000 + threeHours);
  clock.advance(2000 + threeHours);
  f.sweep();
  expect((await (await f.dashboard()).json()).roomState[phone]).toBeUndefined();
  expect(f.generate).not.toHaveBeenCalled();
});

test("dashboard pins are alias-aware and private to the signed-in dashboard account", async () => {
  const f = await fixture();
  const changePin = (jid: string, pinned: boolean) =>
    f.dashboard(`/${encodeURIComponent(jid)}/pin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pinned }),
    });
  const pin = await changePin(lid, true);
  expect(pin.status).toBe(200);
  resetChatRoomWorkCache();
  expect((await (await f.dashboard()).json()).roomState[phone]).toEqual({ pinned: true });
  const coworker = await sign(
    { sub: "coworker", username: "coworker", role: "admin" },
    config.dashboard.jwtSecret,
  );
  const otherView = await f.dashboard("", { headers: { Authorization: `Bearer ${coworker}` } });
  expect(otherView.status).toBe(200);
  expect((await otherView.json()).roomState[phone]).toBeUndefined();
  const unassigned = await sign(
    { sub: randomUUID(), username: "unassigned", role: "assistant" },
    config.dashboard.jwtSecret,
  );
  expect(
    (
      await f.dashboard(`/${lid}/pin`, {
        method: "POST",
        headers: { Authorization: `Bearer ${unassigned}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pinned: false }),
      })
    ).status,
  ).toBe(403);
  expect((await changePin(phone, false)).status).toBe(200);
  expect((await (await f.dashboard()).json()).roomState[phone]).toBeUndefined();
});

test("dashboard takeover blocks AI queueing for the same contact under its LID", async () => {
  const f = await fixture({
    ai: {
      enabled: true,
      mode: "always",
      driver: "webhook",
      agentUrl: "https://example.invalid/agent",
      model: "fixture",
    },
  });
  // Confirm that the configured driver can enqueue before claiming the room.
  await f.receive(message(lid));
  expect(f.session.aiPending).toBe(1);
  await f.takeover();
  await f.receive(message(lid));
  expect(f.session.aiPending).toBe(0);
  expect(f.sent).toEqual([]);
  expect(f.webhook).toHaveBeenCalledTimes(2);
});

test("held location messages cannot trigger fallback on webhook failure, even in a mixed batch", async () => {
  const f = await fixture(
    {
      autoReply: {
        enabled: true,
        message: "Static reply",
        type: "on_webhook_fail",
        policy: "fallback",
      },
    },
    true,
  );
  await f.takeover();
  await f.receive(message(phone, { locationMessage: {} }), message(other));
  expect(f.sent).toEqual([other]);
  await f.takeover("DELETE");
  await f.receive(message(phone, { locationMessage: {} }));
  expect(f.sent).toEqual([other, phone]);
});

test("takeover during simulated typing blocks socket delivery but not operator sends", async () => {
  const f = await fixture({ simulateTyping: true });
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const thinkMin = config.humanize.thinkMinMs;
  config.humanize.thinkMinMs = 0;
  cleanup.push(() => {
    config.humanize.thinkMinMs = thinkMin;
  });
  spyOn(f.socket, "presenceSubscribe").mockImplementation(async () => {
    started.resolve();
    await resume.promise;
    throw new Error("Fixture does not send real typing presence");
  });
  const pending = f.receive(message(phone));
  try {
    await started.promise;
    await f.takeover();
  } finally {
    resume.resolve();
    await pending;
  }
  expect(f.sent).toEqual([]);
  await f.session.sendMessage(phone, { text: "Manual reply" }, { simulateTyping: false });
  expect(f.sent).toEqual([phone]);
});

test("the AI send tool refuses automation from or into a held room", async () => {
  const f = await fixture();
  const exists = spyOn(f.session, "isOnWhatsApp").mockResolvedValue(true);
  await f.takeover();
  expect((await f.tool(lid, other)).ok).toBe(false);
  expect((await f.tool(other, lid)).ok).toBe(false);
  expect(f.sent).toEqual([]);
  expect(exists).not.toHaveBeenCalled();
  await f.takeover("DELETE");
  expect((await f.tool(lid, other)).ok).toBe(true);
  expect(f.sent).toEqual([other]);
});

test("agent replies with a bare number are refused while the room is held", async () => {
  const f = await fixture();
  const enabled = spyOn(connectionManager, "hasSession").mockReturnValue(true);
  const exists = spyOn(f.session, "isOnWhatsApp").mockResolvedValue(true);
  const tokens = config.ai.replyTokens;
  const globalToken = config.auth.globalToken;
  config.ai.replyTokens = new Map([[f.id, "fixture-agent-token"], ["other-session", "other-fixture-token"]]);
  config.auth.globalToken = "";
  cleanup.push(() => {
    enabled.mockRestore();
    exists.mockRestore();
    config.ai.replyTokens = tokens;
    config.auth.globalToken = globalToken;
  });
  const reply = (receiver = "628111001001", sourceTimestamp?: number, sessionId = f.id) =>
    agentRoutes.request(`/${sessionId}/reply`, {
      method: "POST",
      headers: { Authorization: "Bearer fixture-agent-token", "Content-Type": "application/json" },
      body: JSON.stringify({ receiver, message: { text: "Agent reply" }, sourceTimestamp }),
    });
  expect((await reply(phone, undefined, "other-session")).status).toBe(401);
  expect(enabled).not.toHaveBeenCalled();
  expect(exists).not.toHaveBeenCalled();
  await f.takeover();
  expect((await reply()).status).toBe(409);
  expect((await reply(lid)).status).toBe(409);
  expect(f.sent).toEqual([]);
  await f.takeover("DELETE");

  // The hold can start after the first guard while the phone lookup awaits.
  const started = Promise.withResolvers<void>();
  const registration = Promise.withResolvers<boolean>();
  exists.mockImplementationOnce(() => {
    started.resolve();
    return registration.promise;
  });
  const pending = reply();
  try {
    await started.promise;
    await f.takeover();
  } finally {
    registration.resolve(true);
  }
  expect((await pending).status).toBe(409);
  expect(f.sent).toEqual([]);

  await f.takeover("DELETE");
  expect((await reply()).status).toBe(200);
  expect(f.sent).toEqual([phone]);

  const clock = fakeClock();
  const handover = f.session.requestHandover(phone);
  const during = await reply(lid, clock.start);
  expect(during.status).toBe(409);
  expect((await during.json()).data.humanOwnedUntil).toBeNull();
  clock.advance(1000);
  expect(f.session.resolveHandover(phone, handover.requestedAt)).toBe(true);
  clock.advance(2000);
  expect((await reply(lid)).status).toBe(409);
  expect((await reply(lid, clock.start)).status).toBe(409);
  expect((await reply(lid, Date.now())).status).toBe(200);
  expect(f.sent).toEqual([phone, lid]);
});
