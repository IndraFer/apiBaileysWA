import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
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
    socket: unknown;
    deliverAiReply: (conversationId: string, text: string, lastMessage: WAMessage) => Promise<void>;
    generateAiReply: (
      input: { conversationId: string; texts: string[] },
      isCurrent: () => boolean,
    ) => Promise<{ ok: boolean; text?: string | null; error?: string }>;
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
  test("merges consecutive assistant bubbles within gap into one turn", () => {
    const base = 1_700_000_000_000;
    const turns = selectHistory(
      [
        { text: "Halo", fromMe: false, timestamp: base },
        { text: "Hai kak!", fromMe: true, timestamp: base + 2000 },
        { text: "Ada yang bisa dibantu?", fromMe: true, timestamp: base + 4000 },
        { text: "Mau tanya harga", fromMe: false, timestamp: base + 10000 },
        // Separate assistant turn much later (>30s)
        { text: "Cek lagi ya kak", fromMe: true, timestamp: base + 60000 },
      ],
      { maxMessages: 3, maxAgeMs: 0, maxChars: 0, now: base + 70000 },
    );

    expect(turns).toHaveLength(3);
    expect(turns[0]).toEqual({ role: "assistant", content: "Hai kak!\n\nAda yang bisa dibantu?" });
    expect(turns[1]).toEqual({ role: "user", content: "Mau tanya harga" });
    expect(turns[2]).toEqual({ role: "assistant", content: "Cek lagi ya kak" });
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
      )) as typeof fetch;

    const { id, phone, session, internal, sent } = createConnectionFixture();
    // Inject an API key so generateAgentReply proceeds
    session.updateOptions({
      ai: {
        ...session.getOptions().ai,
        credentials: encryptSecret(serializeCredentials("sk-test", {})),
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
