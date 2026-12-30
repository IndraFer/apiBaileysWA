import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { WAMessage } from "@whiskeysockets/baileys";
import { BaileysConnection } from "@/baileys/connection";
import config from "@/config";
import { encryptSecret } from "@/lib/secretBox";
import { aiConfigPatchSchema } from "@/schemas/session";
import { generateAgentReply, resolveAiConfig, serializeCredentials } from "@/services/aiAgent";
import { selectHistory } from "@/services/aiHistory";
import { getAiMetrics, resetAiMetrics } from "@/services/aiMetrics";
import {
  BUBBLE_SPLIT_MARKER,
  mergeSegmentsToBudget,
  pickTurnBubbleBudget,
  resolveMultiBubbleConfig,
  splitReplyIntoBubbles,
  splitSafeParagraphs,
  stripBubbleMarkers,
} from "@/services/bubbleSplitter";
import type { ConversationRouter } from "@/services/conversationRouter";
import { clearTakeover, setTakeover } from "@/services/manualTakeover";

const originalFetch = globalThis.fetch;
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  globalThis.fetch = originalFetch;
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const baseCfg = resolveMultiBubbleConfig({
  enabled: true,
  targetBubbles: 3,
  randomize: true,
  delayMinMs: 300,
  delayMaxMs: 400,
  maxTotalDelayMs: 1000,
  fallbackMinChars: 120,
  allowInGroups: false,
});

function createConnectionFixture(
  overrides: {
    multiBubble?: Parameters<typeof resolveMultiBubbleConfig>[0];
    simulateTyping?: boolean;
    onSend?: (jid: string, content: unknown, options: unknown, index: number) => void;
    onPresence?: (type: string, jid: string) => void;
  } = {},
) {
  const id = `multibubble_test_${randomUUID()}`;
  const phone = "628111009999@s.whatsapp.net";
  const sent: Array<{ jid: string; content: unknown; options: { quoted?: WAMessage } }> = [];
  const presences: Array<{ type: string; jid: string }> = [];

  const session = new BaileysConnection(id, {
    autoReadMessages: false,
    autoMarkOnline: false,
    simulateTyping: overrides.simulateTyping ?? false,
    ai: {
      enabled: true,
      mode: "always",
      driver: "openai",
      baseUrl: "https://provider.example/v1",
      model: "test-model",
      multiBubble: overrides.multiBubble ?? {
        enabled: true,
        targetBubbles: 3,
        randomize: false,
        delayMinMs: 300,
        delayMaxMs: 300,
        maxTotalDelayMs: 1000,
        fallbackMinChars: 120,
        allowInGroups: false,
      },
    },
  });

  const internal = session as unknown as {
    _isConnected: boolean;
    socket: {
      authState: { creds: { me: { id: string } } };
      destroy: () => Promise<void>;
      presenceSubscribe: () => Promise<void>;
      sendPresenceUpdate: (type: string, jid: string) => Promise<void>;
      sendMessage: (
        jid: string,
        content: { text?: string },
        options?: { quoted?: WAMessage; messageId?: string },
      ) => Promise<WAMessage>;
    };
    aiRouter: ConversationRouter;
    signalAiWorking: () => Promise<boolean>;
    deliverAiReply: (
      conversationId: string,
      text: string,
      lastMessage: WAMessage,
      rng?: () => number,
    ) => Promise<void>;
    generateAiReply: (
      input: { conversationId: string; texts: string[] },
      isCurrent: () => boolean,
    ) => Promise<{ ok: boolean; text?: string | null; error?: string }>;
    buildHistory: (
      conversationId: string,
      currentTexts: string[],
    ) => Array<{ role: "user" | "assistant"; content: string }>;
    handleMessagesUpsert: (payload: {
      messages: WAMessage[];
      type: "notify" | "append";
    }) => Promise<void>;
  };

  internal.socket = {
    authState: { creds: { me: { id: "628000000000@s.whatsapp.net" } } },
    destroy: async () => {},
    presenceSubscribe: async () => {},
    sendPresenceUpdate: async (type: string, jid: string) => {
      presences.push({ type, jid });
      overrides.onPresence?.(type, jid);
    },
    sendMessage: async (
      jid: string,
      content: unknown,
      options?: { quoted?: WAMessage; messageId?: string },
    ) => {
      const idx = sent.length;
      sent.push({ jid, content, options: options ?? {} });
      overrides.onSend?.(jid, content, options, idx);
      return { key: { id: options?.messageId ?? randomUUID(), remoteJid: jid } };
    },
  };
  internal._isConnected = true;

  cleanups.push(async () => {
    clearTakeover(id, phone);
    session.markDeleted();
    await session.destroy();
    rmSync(`sessions/md_${id}`, { recursive: true, force: true });
  });

  return { id, phone, session, internal, sent, presences };
}

function inboundMsg(remoteJid: string, id = `msg-${randomUUID()}`): WAMessage {
  return {
    key: { id, remoteJid, fromMe: false },
    message: { conversation: "Halo kak" },
    messageTimestamp: Math.floor(Date.now() / 1000),
  };
}

function saveToStore(session: BaileysConnection, msg: WAMessage): void {
  const store = session.getStore() as unknown as {
    addMessage: (jid: string, message: WAMessage) => boolean;
  };
  store.addMessage(msg.key.remoteJid ?? "", msg);
}

describe("bubbleSplitter", () => {
  test("strips markers cleanly when disabled or in disallowed groups", () => {
    const raw = `Halo kak! ${BUBBLE_SPLIT_MARKER} Ini jawabannya. <<< split >>> Ada lagi?`;
    expect(stripBubbleMarkers(raw)).toBe("Halo kak!\n\nIni jawabannya.\n\nAda lagi?");

    const disabled = { ...baseCfg, enabled: false };
    expect(splitReplyIntoBubbles(raw, disabled)).toEqual([
      "Halo kak!\n\nIni jawabannya.\n\nAda lagi?",
    ]);

    expect(splitReplyIntoBubbles(raw, baseCfg, { isGroup: true })).toEqual([
      "Halo kak!\n\nIni jawabannya.\n\nAda lagi?",
    ]);

    const groupAllowed = { ...baseCfg, allowInGroups: true, randomize: false };
    expect(splitReplyIntoBubbles(raw, groupAllowed, { isGroup: true })).toEqual([
      "Halo kak!",
      "Ini jawabannya.",
      "Ada lagi?",
    ]);
  });

  test("keeps short replies without markers as one bubble", () => {
    expect(splitReplyIntoBubbles("Siap kak, sudah kami catat.", baseCfg)).toEqual([
      "Siap kak, sudah kami catat.",
    ]);
  });

  test("randomizes bubble count organically around targetBubbles (~X)", () => {
    const segments = "Satu <<<SPLIT>>> Dua <<<SPLIT>>> Tiga <<<SPLIT>>> Empat <<<SPLIT>>> Lima";
    const counts = new Set<number>();
    for (let i = 0; i < 20; i += 1) {
      const rng = () => i / 20;
      const bubbles = splitReplyIntoBubbles(segments, baseCfg, { rng });
      counts.add(bubbles.length);
      expect(bubbles.length).toBeGreaterThanOrEqual(1);
      expect(bubbles.length).toBeLessThanOrEqual(4); // target 3 + 1
    }
    // Should produce more than one distinct count (not mechanically fixed)
    expect(counts.size).toBeGreaterThanOrEqual(2);

    // Non-randomized strictly caps at targetBubbles
    const fixed = { ...baseCfg, randomize: false, targetBubbles: 3 };
    expect(splitReplyIntoBubbles(segments, fixed)).toHaveLength(3);

    // Target 6 + 1 still obeys ABSOLUTE_MAX_BUBBLES (6)
    const maxCfg = resolveMultiBubbleConfig({ enabled: true, targetBubbles: 6, randomize: true });
    expect(pickTurnBubbleBudget(10, 500, maxCfg, () => 0.99)).toBe(6);
  });

  test("fallback splitter preserves lists, price blocks, lead-ins, and fenced code blocks", () => {
    const text = [
      "Halo kak, ini informasi harga kami.",
      "Daftar harga paket:",
      "- Basic: Rp 100.000\n- Pro: Rp 250.000\n- Enterprise: Rp 500.000",
      "Mau pilih paket yang mana kak?",
    ].join("\n\n");

    const blocks = splitSafeParagraphs(text);
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toBe("Halo kak, ini informasi harga kami.");
    expect(blocks[1]).toContain("Daftar harga paket:");
    expect(blocks[1]).toContain("Enterprise: Rp 500.000");
    expect(blocks[2]).toBe("Mau pilih paket yang mana kak?");

    // Consecutive numbered items separated by blank lines stay together
    const numbered = "Langkah:\n\n1. Buka aplikasi\n\n2. Klik menu\n\n3. Selesai\n\nAda kendala?";
    const numberedBlocks = splitSafeParagraphs(numbered);
    expect(numberedBlocks).toHaveLength(2);
    expect(numberedBlocks[0]).toContain("1. Buka aplikasi");
    expect(numberedBlocks[0]).toContain("3. Selesai");

    // Fenced code blocks stay intact
    const withCode =
      "Contoh kode:\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\nSemoga membantu ya kak.";
    const codeBlocks = splitSafeParagraphs(withCode);
    expect(codeBlocks.some((b) => b.includes("const a = 1;\n\nconst b = 2;"))).toBe(true);
  });

  test("mergeSegmentsToBudget merges shortest adjacent pairs", () => {
    expect(mergeSegmentsToBudget(["a", "bb", "cccccc"], 2)).toEqual(["a\n\nbb", "cccccc"]);
  });
});

describe("aiAgent prompt guidance", () => {
  test("includes <response_format> only when multi-bubble is active for chat", async () => {
    const capturedSystems: string[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const sys = body.messages?.find((m) => m.role === "system")?.content ?? "";
      capturedSystems.push(sys);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Halo kak!" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const aiOn = resolveAiConfig({
      enabled: true,
      mode: "always",
      driver: "openai",
      baseUrl: "https://provider.example/v1",
      model: "test-model",
      multiBubble: { enabled: true, targetBubbles: 3, allowInGroups: false },
    });
    aiOn.apiKey = "sk-test";

    await generateAgentReply({
      sessionId: "s1",
      conversationId: "628111000111@s.whatsapp.net",
      texts: ["halo"],
      history: [],
      ai: aiOn,
    });
    expect(capturedSystems[0]).toContain("<response_format>");
    expect(capturedSystems[0]).toContain(BUBBLE_SPLIT_MARKER);

    await generateAgentReply({
      sessionId: "s1",
      conversationId: "120363000000000000@g.us",
      texts: ["halo"],
      history: [],
      ai: aiOn,
    });
    expect(capturedSystems[1]).not.toContain("<response_format>");

    const aiGroupOn = { ...aiOn, multiBubble: { ...aiOn.multiBubble, allowInGroups: true } };
    await generateAgentReply({
      sessionId: "s1",
      conversationId: "120363000000000000@g.us",
      texts: ["halo"],
      history: [],
      ai: aiGroupOn,
    });
    expect(capturedSystems[2]).toContain("<response_format>");
  });
});

describe("aiHistory coalescing", () => {
  test("merges consecutive assistant bubbles only when they share the same turnId", () => {
    const base = 1_700_000_000_000;
    const turns = selectHistory(
      [
        { text: "Halo", fromMe: false, timestamp: base },
        { text: "Hai kak!", fromMe: true, timestamp: base + 2000, turnId: "t1" },
        { text: "Ada yang bisa dibantu?", fromMe: true, timestamp: base + 4000, turnId: "t1" },
        // Same turnId even past 30s still merges because turnId is explicit.
        { text: "Silakan info kebutuhan.", fromMe: true, timestamp: base + 45000, turnId: "t1" },
        // Adjacent fromMe without turnId (staff / REST API) must NOT merge.
        { text: "Pesan staf 1", fromMe: true, timestamp: base + 46000 },
        { text: "Pesan staf 2", fromMe: true, timestamp: base + 47000 },
        // Different turnId must NOT merge.
        { text: "Turn kedua", fromMe: true, timestamp: base + 48000, turnId: "t2" },
      ],
      { maxMessages: 10, maxAgeMs: 0, maxChars: 0, now: base + 70000 },
    );

    expect(turns).toEqual([
      { role: "user", content: "Halo" },
      {
        role: "assistant",
        content: "Hai kak!\n\nAda yang bisa dibantu?\n\nSilakan info kebutuhan.",
      },
      { role: "assistant", content: "Pesan staf 1" },
      { role: "assistant", content: "Pesan staf 2" },
      { role: "assistant", content: "Turn kedua" },
    ]);
  });
});

describe("BaileysConnection multi-bubble delivery", () => {
  test("quotes only bubble 1, emits composing/paused between bubbles, respects idempotency", async () => {
    const savedThinkMin = config.humanize.thinkMinMs;
    const savedThinkMax = config.humanize.thinkMaxMs;
    const savedTypingProp = config.humanize.typingProportional;
    const savedDelayMin = config.simulation.typingDelayMinMs;
    const savedDelayMax = config.simulation.typingDelayMaxMs;
    config.humanize.thinkMinMs = 0;
    config.humanize.thinkMaxMs = 0;
    config.humanize.typingProportional = false;
    config.simulation.typingDelayMinMs = 0;
    config.simulation.typingDelayMaxMs = 0;
    cleanups.push(() => {
      config.humanize.thinkMinMs = savedThinkMin;
      config.humanize.thinkMaxMs = savedThinkMax;
      config.humanize.typingProportional = savedTypingProp;
      config.simulation.typingDelayMinMs = savedDelayMin;
      config.simulation.typingDelayMaxMs = savedDelayMax;
    });

    const { phone, internal, sent, presences } = createConnectionFixture({
      simulateTyping: true,
      multiBubble: {
        enabled: true,
        targetBubbles: 3,
        randomize: false,
        delayMinMs: 300,
        delayMaxMs: 300,
        maxTotalDelayMs: 1000,
      },
    });
    const msg = inboundMsg(phone, "dup-msg-1");
    const reply = "Halo kak! <<<SPLIT>>> Ini jawabannya ya. <<<SPLIT>>> Ada lagi yang mau ditanya?";

    await internal.deliverAiReply(phone, reply, msg);
    expect(sent).toHaveLength(3);
    expect(sent[0]?.options.quoted?.key.id).toBe("dup-msg-1");
    expect(sent[1]?.options.quoted).toBeUndefined();
    expect(sent[2]?.options.quoted).toBeUndefined();
    expect(presences.some((p) => p.type === "composing")).toBe(true);
    expect(presences.some((p) => p.type === "paused")).toBe(true);

    // Re-delivering the exact same messageId must be skipped by idempotency keys
    await internal.deliverAiReply(phone, reply, msg);
    expect(sent).toHaveLength(3);
  });

  test("stops remaining bubbles immediately when human takes over after bubble 1", async () => {
    const holder: { id: string } = { id: "" };
    const { id, phone, internal, sent } = createConnectionFixture({
      onSend: (_jid, _content, _options, idx) => {
        if (idx === 0) setTakeover(holder.id, phone, Date.now() + 60_000, "agent");
      },
    });
    holder.id = id;

    const msg = inboundMsg(phone, "takeover-msg-1");
    await internal.deliverAiReply(phone, "Bubble 1 <<<SPLIT>>> Bubble 2 <<<SPLIT>>> Bubble 3", msg);

    expect(sent).toHaveLength(1);
  });

  test("counts 1 multi-bubble reply packet as 1 AI turn in metrics", async () => {
    resetAiMetrics();
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "Satu <<<SPLIT>>> Dua <<<SPLIT>>> Tiga" } }],
          usage: { prompt_tokens: 15, completion_tokens: 12 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const { id, phone, session, internal, sent } = createConnectionFixture();
    // Inject an API key so generateAgentReply proceeds
    session.updateOptions({
      ai: {
        ...session.getOptions().ai,
        credentials: encryptSecret(serializeCredentials("sk-test", {})) ?? undefined,
      },
    });

    const gen = await internal.generateAiReply(
      { conversationId: phone, texts: ["halo"] },
      () => true,
    );
    expect(gen.ok).toBe(true);
    expect(gen.text).toBe("Satu <<<SPLIT>>> Dua <<<SPLIT>>> Tiga");
    if (!gen.text) throw new Error("Expected reply text");

    await internal.deliverAiReply(phone, gen.text, inboundMsg(phone, "metrics-msg-1"));
    expect(sent).toHaveLength(3);

    const metrics = getAiMetrics(id);
    expect(metrics.counters.aiReplies).toBe(1);
  });

  test("cancels unsent bubbles on follow-up message and drains follow-up without needing a third message", async () => {
    const { phone, session, internal, sent } = createConnectionFixture({
      multiBubble: {
        enabled: true,
        targetBubbles: 3,
        randomize: false,
        delayMinMs: 300,
        delayMaxMs: 300,
        maxTotalDelayMs: 1000,
      },
    });
    session.updateOptions({
      routing: { batchIdleMs: 30, batchMaxWaitMs: 60, maxBatchMessages: 8 },
      ai: {
        ...session.getOptions().ai,
        credentials: encryptSecret(serializeCredentials("sk-test", {})) ?? undefined,
      },
    });

    const recordedTurns: Array<{
      texts: string[];
      history: Array<{ role: string; content: string }>;
    }> = [];
    const secondTurnDone = Promise.withResolvers<void>();

    // Record inbound/outbound messages into MemoryStore so buildHistory sees real delivered bubbles.
    const msg1: WAMessage = {
      key: { id: "m1", remoteJid: phone, fromMe: false },
      message: { conversation: "Apakah tersedia?" },
      messageTimestamp: Math.floor(Date.now() / 1000),
    };
    const msg2: WAMessage = {
      key: { id: "m2", remoteJid: phone, fromMe: false },
      message: { conversation: "Maksud saya yang ukuran XL." },
      messageTimestamp: Math.floor(Date.now() / 1000) + 1,
    };

    const origSend = internal.socket.sendMessage;
    internal.socket.sendMessage = async (jid, content, options) => {
      const res = await origSend(jid, content, options);
      saveToStore(session, {
        key: { id: res.key.id, remoteJid: jid, fromMe: true },
        message: { conversation: content.text ?? "" },
        messageTimestamp: Math.floor(Date.now() / 1000) + sent.length,
      });
      if (sent.length === 1) {
        // Follow-up arrives right after bubble 1 is sent while turn 1 is still flushing.
        saveToStore(session, msg2);
        internal.aiRouter.enqueue(phone, ["Maksud saya yang ukuran XL."], msg2);
      }
      return res;
    };

    spyOn(internal, "generateAiReply").mockImplementation(async (input) => {
      const history = internal.buildHistory(input.conversationId, input.texts);
      recordedTurns.push({ texts: input.texts, history });
      if (recordedTurns.length === 1) {
        return {
          ok: true,
          text: "Bisa, Kak. <<<SPLIT>>> Untuk ukuran M ready. <<<SPLIT>>> Mau pesan?",
        };
      }
      secondTurnDone.resolve();
      return { ok: true, text: "Untuk ukuran XL juga ready, Kak." };
    });

    saveToStore(session, msg1);
    internal.aiRouter.enqueue(phone, ["Apakah tersedia?"], msg1);

    await secondTurnDone.promise;
    // Allow turn 2 delivery to finish.
    await new Promise((resolve) => setTimeout(resolve, 60));

    const sentTexts = sent.map((entry) => (entry.content as { text?: string }).text ?? "");
    expect(sentTexts).toEqual(["Bisa, Kak.", "Untuk ukuran XL juga ready, Kak."]);
    expect(sentTexts.some((t) => t.includes("ukuran M"))).toBe(false);

    // Turn 2 saw only the delivered bubble ("Bisa, Kak."), never the cancelled size-M bubble.
    expect(recordedTurns).toHaveLength(2);
    expect(recordedTurns[1]?.texts).toEqual(["Maksud saya yang ukuran XL."]);
    expect(recordedTurns[1]?.history.some((h) => h.content.includes("Bisa, Kak."))).toBe(true);
    expect(recordedTurns[1]?.history.some((h) => h.content.includes("ukuran M"))).toBe(false);
  });

  test("cancels the first bubble when a follow-up queues during simulated typing", async () => {
    const { humanize, simulation } = config;
    const savedHumanize = { ...humanize };
    const savedSimulation = { ...simulation };
    Object.assign(humanize, { thinkMinMs: 0, typingProportional: false, presenceDedupeMs: 0 });
    Object.assign(simulation, { typingDelayMinMs: 20, typingDelayMaxMs: 20 });
    cleanups.push(() => {
      Object.assign(humanize, savedHumanize);
      Object.assign(simulation, savedSimulation);
    });

    const revisedSent = Promise.withResolvers<void>();
    let injected = false;
    const { phone, session, internal, sent } = createConnectionFixture({
      simulateTyping: true,
      onPresence: (type) => {
        if (type !== "composing" || injected) return;
        injected = true;
        internal.aiRouter.enqueue(phone, ["Maksud saya XL"], inboundMsg(phone, "typing-m2"));
      },
      onSend: (_jid, content) => {
        if ((content as { text: string }).text === "Untuk ukuran XL ready.") revisedSent.resolve();
      },
    });
    session.updateOptions({
      routing: { batchIdleMs: 25, batchMaxWaitMs: 60, maxBatchMessages: 8 },
      ai: {
        ...session.getOptions().ai,
        credentials: encryptSecret(serializeCredentials("sk-test", {})) ?? undefined,
      },
    });
    // Trigger the correction during outbound typing, not generation presence.
    spyOn(internal, "signalAiWorking").mockResolvedValue(false);
    spyOn(internal, "generateAiReply").mockImplementation(async ({ texts }) => ({
      ok: true,
      text: texts.includes("Maksud saya XL")
        ? "Untuk ukuran XL ready."
        : "Untuk ukuran M ready. <<<SPLIT>>> Mau pesan?",
    }));
    internal.aiRouter.enqueue(phone, ["Apakah tersedia?"], inboundMsg(phone, "typing-m1"));
    await revisedSent.promise;
    expect(injected).toBe(true);
    expect(sent.map(({ content }) => (content as { text: string }).text)).toEqual([
      "Untuk ukuran XL ready.",
    ]);
  });

  test.each(["follow-up", "socket replacement"] as const)(
    "cancels a later bubble when %s happens during outbound pacing",
    async (cause) => {
      const { globalPacingMinMs, globalPacingMaxMs } = config.humanize;
      config.humanize.globalPacingMinMs = 20;
      config.humanize.globalPacingMaxMs = 20;
      cleanups.push(() => {
        Object.assign(config.humanize, { globalPacingMinMs, globalPacingMaxMs });
      });
      const { phone, session, internal, sent } = createConnectionFixture();
      const send = session.sendAutomaticMessage.bind(session);
      const originalSocket = internal.socket;
      const spy = spyOn(session, "sendAutomaticMessage").mockImplementation(
        (jid, content, options) => {
          const result = send(jid, content, options);
          if ("text" in content && content.text === "Old details") {
            // send() has entered its pacing wait but has not touched the socket.
            if (cause === "follow-up") {
              internal.aiRouter.enqueue(phone, ["Correction"], inboundMsg(phone, "pace-m2"));
            } else {
              internal.socket = { ...originalSocket };
            }
          }
          return result;
        },
      );
      const message = inboundMsg(phone, "pace-m1");
      await internal.deliverAiReply(phone, "First bubble <<<SPLIT>>> Old details", message);
      await internal.deliverAiReply(phone, "First bubble <<<SPLIT>>> Old details", message);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(sent.map(({ content }) => (content as { text: string }).text)).toEqual([
        "First bubble",
      ]);
    },
  );

  test("aborts think delay immediately without emitting composing presence", async () => {
    const { humanize, simulation } = config;
    const savedHumanize = { ...humanize };
    const savedSimulation = { ...simulation };
    Object.assign(humanize, {
      thinkMinMs: 2000,
      thinkMaxMs: 2000,
      typingProportional: false,
      presenceDedupeMs: 0,
    });
    Object.assign(simulation, { typingDelayMinMs: 2000, typingDelayMaxMs: 2000 });
    cleanups.push(() => {
      Object.assign(humanize, savedHumanize);
      Object.assign(simulation, savedSimulation);
    });

    const { id, phone, internal, sent, presences } = createConnectionFixture({
      simulateTyping: true,
    });
    const timer = setTimeout(() => {
      setTakeover(id, phone, Date.now() + 60_000, "agent");
      // Abort the active delivery wait immediately as pauseAutomation would.
      (
        internal as unknown as { abortActiveDelivery: (jids: string[]) => void }
      ).abortActiveDelivery([phone]);
    }, 30);
    cleanups.push(() => clearTimeout(timer));

    const started = Date.now();
    await internal.deliverAiReply(
      phone,
      "Bubble 1 <<<SPLIT>>> Bubble 2",
      inboundMsg(phone, "think-1"),
    );
    const elapsedMs = Date.now() - started;

    expect(elapsedMs).toBeLessThan(600);
    expect(sent).toHaveLength(0);
    expect(presences.some((p) => p.type === "composing")).toBe(false);
  });

  test("wakes up immediately during typing and skips global pacing on follow-up", async () => {
    const { humanize, simulation } = config;
    const savedHumanize = { ...humanize };
    const savedSimulation = { ...simulation };
    Object.assign(humanize, {
      thinkMinMs: 0,
      thinkMaxMs: 0,
      typingProportional: false,
      presenceDedupeMs: 0,
      globalPacingMinMs: 2000,
      globalPacingMaxMs: 2000,
    });
    Object.assign(simulation, { typingDelayMinMs: 2000, typingDelayMaxMs: 2000 });
    cleanups.push(() => {
      Object.assign(humanize, savedHumanize);
      Object.assign(simulation, savedSimulation);
    });

    const revisedSent = Promise.withResolvers<void>();
    let injected = false;
    const { phone, session, internal, sent, presences } = createConnectionFixture({
      simulateTyping: true,
      onPresence: (type) => {
        if (type !== "composing" || injected) return;
        injected = true;
        // Turn 1 enters long typing; enqueue follow-up immediately.
        setTimeout(() => {
          internal.aiRouter.enqueue(phone, ["Maksud saya XL"], inboundMsg(phone, "fast-m2"));
        }, 20);
      },
      onSend: (_jid, content) => {
        if ((content as { text: string }).text === "Untuk ukuran XL ready.") {
          // Restore short pacing so turn 2 sends fast.
          revisedSent.resolve();
        }
      },
    });
    session.updateOptions({
      routing: { batchIdleMs: 25, batchMaxWaitMs: 60, maxBatchMessages: 8 },
      ai: {
        ...session.getOptions().ai,
        credentials: encryptSecret(serializeCredentials("sk-test", {})) ?? undefined,
      },
    });
    spyOn(internal, "signalAiWorking").mockResolvedValue(false);
    spyOn(internal, "generateAiReply").mockImplementation(async ({ texts }) => {
      if (texts.includes("Maksud saya XL")) {
        humanize.globalPacingMinMs = 0;
        humanize.globalPacingMaxMs = 0;
        simulation.typingDelayMinMs = 10;
        simulation.typingDelayMaxMs = 10;
        return { ok: true, text: "Untuk ukuran XL ready." };
      }
      return { ok: true, text: "Untuk ukuran M ready. <<<SPLIT>>> Mau pesan?" };
    });

    const started = Date.now();
    internal.aiRouter.enqueue(phone, ["Apakah tersedia?"], inboundMsg(phone, "fast-m1"));
    await revisedSent.promise;
    const elapsedMs = Date.now() - started;

    expect(injected).toBe(true);
    expect(elapsedMs).toBeLessThan(800);
    expect(presences.some((p) => p.type === "paused")).toBe(true);
    expect(sent.map(({ content }) => (content as { text: string }).text)).toEqual([
      "Untuk ukuran XL ready.",
    ]);
  });

  test("skips composing when a follow-up queues during presence subscription", async () => {
    const { thinkMinMs, typingProportional } = config.humanize;
    const { typingDelayMinMs, typingDelayMaxMs } = config.simulation;
    Object.assign(config.humanize, { thinkMinMs: 0, typingProportional: false });
    Object.assign(config.simulation, { typingDelayMinMs: 20, typingDelayMaxMs: 20 });
    cleanups.push(() => {
      Object.assign(config.humanize, { thinkMinMs, typingProportional });
      Object.assign(config.simulation, { typingDelayMinMs, typingDelayMaxMs });
    });
    const { phone, internal, sent, presences } = createConnectionFixture({ simulateTyping: true });
    const subscribed = Promise.withResolvers<void>();
    const resumeSubscription = Promise.withResolvers<void>();
    internal.socket.presenceSubscribe = () => {
      subscribed.resolve();
      return resumeSubscription.promise;
    };

    const delivery = internal.deliverAiReply(phone, "Old answer", inboundMsg(phone, "subscribe-m1"));
    await subscribed.promise;
    internal.aiRouter.enqueue(phone, ["Correction"], inboundMsg(phone, "subscribe-m2"));
    resumeSubscription.resolve();
    await delivery;

    expect(sent).toHaveLength(0);
    expect(presences).toEqual([]);
  });

  test("does not cancel multi-bubble group reply on non-triggering group chatter", async () => {
    const groupJid = "120363000000000001@g.us";
    const { session, internal, sent } = createConnectionFixture({
      multiBubble: {
        enabled: true,
        targetBubbles: 3,
        randomize: false,
        delayMinMs: 300,
        delayMaxMs: 300,
        maxTotalDelayMs: 1000,
        allowInGroups: true,
      },
      onSend: (_jid, _content, _options, idx) => {
        if (idx === 0) {
          // Non-mentioned chatter in mention-only mode must NOT enter aiRouter or cancel bubbles.
          void internal.handleMessagesUpsert({
            type: "notify",
            messages: [
              {
                key: {
                  id: "chatter-1",
                  remoteJid: groupJid,
                  participant: "628222000111@s.whatsapp.net",
                  fromMe: false,
                },
                message: { conversation: "btw nanti makan apa?" },
                messageTimestamp: Math.floor(Date.now() / 1000),
              },
            ],
          });
        }
      },
    });
    session.updateOptions({ groupReply: { mode: "mention" } });

    await internal.deliverAiReply(
      groupJid,
      "Siap kak <<<SPLIT>>> Ini detailnya <<<SPLIT>>> Terima kasih",
      inboundMsg(groupJid, "grp-msg-1"),
    );

    expect(sent).toHaveLength(3);
  });

  test("locks split plan per turn so randomization replay cannot duplicate parts, and never replays uncertain failures", async () => {
    const { phone, internal, sent } = createConnectionFixture({
      multiBubble: {
        enabled: true,
        targetBubbles: 3,
        randomize: true,
        delayMinMs: 300,
        delayMaxMs: 300,
        maxTotalDelayMs: 1000,
      },
    });
    const text = "Bagian A <<<SPLIT>>> Bagian B <<<SPLIT>>> Bagian C";
    const msg = inboundMsg(phone, "stable-plan-1");

    // rng=0.05 produces 2 bubbles [A, B\n\nC] (or 1 bubble depending on weights).
    // Even if re-called with rng=0.95 (which would roll 3 bubbles), the locked plan prevents re-splitting or resending.
    await internal.deliverAiReply(phone, text, msg, () => 0.05);
    const firstCount = sent.length;
    expect(firstCount).toBeGreaterThanOrEqual(1);
    expect(firstCount).toBeLessThanOrEqual(3);

    await internal.deliverAiReply(phone, text, msg, () => 0.95);
    expect(sent).toHaveLength(firstCount);

    // Uncertain transport failure must mark the turn closed and refuse blind replay.
    const uncertain = createConnectionFixture();
    let attempts = 0;
    (
      uncertain.internal.socket as { sendMessage: (...args: unknown[]) => Promise<unknown> }
    ).sendMessage = async () => {
      attempts += 1;
      throw new Error("socket timeout");
    };
    const uncertainMsg = inboundMsg(uncertain.phone, "uncertain-1");
    await expect(
      uncertain.internal.deliverAiReply(uncertain.phone, "Satu <<<SPLIT>>> Dua", uncertainMsg),
    ).rejects.toThrow("socket timeout");
    expect(attempts).toBe(1);

    await uncertain.internal.deliverAiReply(uncertain.phone, "Satu <<<SPLIT>>> Dua", uncertainMsg);
    expect(attempts).toBe(1);
  });

  test("records only delivered bubbles into aiMemory", async () => {
    const savedMemoryEnabled = config.aiMemory.enabled;
    config.aiMemory.enabled = true;
    cleanups.push(() => {
      config.aiMemory.enabled = savedMemoryEnabled;
    });

    const holder: { id: string } = { id: "" };
    const { id, phone, internal, sent } = createConnectionFixture({
      onSend: (_jid, _content, _options, idx) => {
        if (idx === 0) setTakeover(holder.id, phone, Date.now() + 60_000, "agent");
      },
    });
    holder.id = id;
    cleanups.push(() => {
      rmSync(join(process.cwd(), config.aiMemory.dir, id), { recursive: true, force: true });
    });

    await internal.deliverAiReply(
      phone,
      "Bubble terkirim <<<SPLIT>>> Bubble batal 2 <<<SPLIT>>> Bubble batal 3",
      inboundMsg(phone, "mem-msg-1"),
    );
    expect(sent).toHaveLength(1);

    const sessionMemDir = join(process.cwd(), config.aiMemory.dir, id);
    expect(existsSync(sessionMemDir)).toBe(true);
    const { readdirSync } = await import("node:fs");
    const files = readdirSync(sessionMemDir).filter((f) => f.endsWith(".jsonl"));
    expect(files.length).toBeGreaterThan(0);
    const content = files.map((f) => readFileSync(join(sessionMemDir, f), "utf8")).join("\n");
    expect(content).toContain("Bubble terkirim");
    expect(content).not.toContain("Bubble batal 2");
    expect(content).not.toContain("Bubble batal 3");
  });

  test("buildHistory coalesces bubbles from one AI turn while keeping non-AI fromMe separate", async () => {
    const { phone, session, internal } = createConnectionFixture({
      multiBubble: {
        enabled: true,
        targetBubbles: 2,
        randomize: false,
        delayMinMs: 300,
        delayMaxMs: 300,
        maxTotalDelayMs: 1000,
      },
    });
    const baseTs = Math.floor(Date.now() / 1000) - 20;
    const origSend = internal.socket.sendMessage;
    let idx = 0;
    internal.socket.sendMessage = async (jid, content, options) => {
      const res = await origSend(jid, content, options);
      saveToStore(session, {
        key: { id: res.key.id, remoteJid: jid, fromMe: true },
        message: { conversation: content.text ?? "" },
        messageTimestamp: baseTs + idx++,
      });
      return res;
    };

    await internal.deliverAiReply(
      phone,
      "Bagian satu <<<SPLIT>>> Bagian dua",
      inboundMsg(phone, "hist-turn-1"),
    );
    // Add a manual staff message right after (no AI turnId)
    saveToStore(session, {
      key: { id: "staff-1", remoteJid: phone, fromMe: true },
      message: { conversation: "Pesan manual staf" },
      messageTimestamp: baseTs + idx++,
    });

    const history = internal.buildHistory(phone, []);
    expect(history).toEqual([
      { role: "assistant", content: "Bagian satu\n\nBagian dua" },
      { role: "assistant", content: "Pesan manual staf" },
    ]);
  });
});

describe("aiConfigPatchSchema validation", () => {
  test("accepts valid multiBubble config and rejects out-of-range values", () => {
    expect(
      aiConfigPatchSchema.safeParse({
        ai: {
          multiBubble: {
            enabled: true,
            targetBubbles: 4,
            randomize: true,
            delayMinMs: 800,
            delayMaxMs: 2500,
            maxTotalDelayMs: 10000,
            fallbackMinChars: 240,
            allowInGroups: true,
          },
        },
      }).success,
    ).toBe(true);

    expect(
      aiConfigPatchSchema.safeParse({
        ai: { multiBubble: { targetBubbles: 9 } },
      }).success,
    ).toBe(false);

    expect(
      aiConfigPatchSchema.safeParse({
        ai: { multiBubble: { delayMinMs: 100 } },
      }).success,
    ).toBe(false);
  });
});
