/**
 * Direct OpenAI-compatible agent driver.
 *
 * Calls an OpenAI-compatible `/chat/completions` endpoint (OpenRouter, OpenAI,
 * Groq, Together, Ollama, …) with optional tool-calling over the configured
 * knowledge endpoints. The provider key and per-endpoint credentials are read
 * from the encrypted session blob, so each WhatsApp number keeps its own.
 *
 * Kept deliberately small: one reply per turn, no streaming, bounded tool
 * rounds. The webhook driver (external gateway) stays as an alternative.
 */
import { setTimeout as delay } from "node:timers/promises";
import type { AiAgentConfig, RagEndpointConfig } from "@/baileys/types";
import config from "@/config";
import { decryptSecret } from "@/lib/secretBox";
import {
  buildSendMessageGuidance,
  buildSendMessageToolSchema,
  type ResolvedSendMessageConfig,
  SEND_MESSAGE_TOOL_NAME,
} from "@/services/aiSendTool";
import {
  buildMultiBubbleGuidance,
  isMultiBubbleActiveForChat,
  type ResolvedMultiBubbleConfig,
  resolveMultiBubbleConfig,
} from "@/services/bubbleSplitter";
import { buildPersonaBlock, buildSecurityBlock, resolvePersona } from "@/services/persona";
import { scrubModelOutput, wrapUserContent } from "@/services/promptGuard";
import {
  buildToolSchemas,
  executeTool,
  findEndpoint,
  type ToolCredential,
  type ToolCredentials,
  type ToolExecution,
} from "@/services/ragTools";
import { maskInternalIds } from "@/services/redaction";
import { buildRuntimeContext } from "@/services/runtimeContext";
import {
  buildWebSearchGuidance,
  buildWebSearchToolSchema,
  executeWebSearch,
  isWebSearchAvailable,
  WEB_SEARCH_TOOL_NAME,
} from "@/services/webSearch";
import { errorToString } from "@/utils/validation";

/** Shape of the decrypted `ai.credentials` blob. */
export interface StoredAiCredentials {
  apiKey?: string;
  endpoints?: ToolCredentials;
}

export interface ResolvedAiConfig {
  enabled: boolean;
  mode: "off" | "window" | "always";
  driver: "openai" | "webhook";
  baseUrl: string;
  model: string;
  apiKey: string;
  temperature: number;
  topP: number;
  minP: number;
  frequencyPenalty: number;
  presencePenalty: number;
  maxTokens: number;
  timeoutMs: number;
  toolMaxRounds: number;
  agentUrl: string;
  systemInstruction: string;
  ragEndpoints: RagEndpointConfig[];
  credentials: ToolCredentials;
  sendMessage: ResolvedSendMessageConfig;
  persona: { scope: "strict" | "flexible" };
  retrieval: { enabled: boolean };
  memory: { model: string };
  webSearch: { enabled: boolean };
  vision: { enabled: boolean; model: string };
  multiBubble: ResolvedMultiBubbleConfig;
}

export interface AgentHistoryMessage {
  role: "user" | "assistant";
  content: string;
}

export interface SendMessageToolInput {
  receiver?: string;
  text: string;
}

/** Executes the built-in send tool against the live session. */
export type SendMessageToolHandler = (input: SendMessageToolInput) => Promise<ToolExecution>;

export interface AgentReplyRequest {
  sessionId: string;
  conversationId: string;
  /** Inbound texts, in arrival order (already batched by the caller). */
  texts: string[];
  history: AgentHistoryMessage[];
  /**
   * Labelled, low-authority memory block. It is placed in the user turn before
   * the customer text, never as a system message.
   */
  memoryBlock?: string;
  ai: ResolvedAiConfig;
  /** Session timezone for the runtime date/time block. */
  timezone?: string;
  /** Injectable clock for tests. */
  now?: Date;
  /** Present only when the session exposes the built-in send tool. */
  sendMessage?: SendMessageToolHandler;
  /** In-memory images for an opt-in vision turn. */
  images?: Array<{ mime: string; data: string }>;
  /** Untrusted title/description metadata for links in the current texts. */
  linkContext?: string;
}

export type AgentReplyResult =
  | {
      ok: true;
      text: string;
      toolsUsed: string[];
      usage?: { promptTokens: number; completionTokens: number };
    }
  | { ok: false; error: string };

/** Read the encrypted credentials blob; unreadable blobs degrade to empty. */
export function readStoredCredentials(blob: string | undefined): StoredAiCredentials {
  const plain = decryptSecret(blob);
  if (!plain) return {};
  try {
    const parsed = JSON.parse(plain) as StoredAiCredentials;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Parse the dashboard's endpoints-only JSON. Accepts either
 * `{ "tool": { "headers": {...} } }` or the legacy
 * `{ "apiKey": "...", "endpoints": {...} }` shape.
 * Returns null when the input is not a valid object.
 */
export function parseEndpointCredentials(raw: string): ToolCredentials | null {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const endpoints = record.endpoints;
    if (endpoints && typeof endpoints === "object" && !Array.isArray(endpoints)) {
      return endpoints as ToolCredentials;
    }
    return record as ToolCredentials;
  } catch {
    return null;
  }
}

/** Serialize credentials for encryption at rest. */
export function serializeCredentials(apiKey: string, endpoints: ToolCredentials): string {
  return JSON.stringify({ apiKey, endpoints });
}

export function isApprovedAgentUrl(url: string): boolean {
  return !!url && (url === config.ai.agentUrl || config.ai.allowedAgentUrls.includes(url));
}

/** Merge per-number settings over the global env defaults. */
export function resolveAiConfig(override?: AiAgentConfig): ResolvedAiConfig {
  const stored = override ?? {};
  const credentials = readStoredCredentials(stored.credentials);
  return {
    enabled: stored.enabled ?? false,
    mode: stored.mode ?? config.ai.mode,
    driver: stored.driver ?? config.ai.driver,
    baseUrl: stored.baseUrl || config.ai.baseUrl,
    model: stored.model || config.ai.model,
    apiKey: credentials.apiKey ?? "",
    temperature: stored.temperature ?? config.ai.temperature,
    topP: stored.topP ?? config.ai.topP,
    minP: stored.minP ?? config.ai.minP,
    frequencyPenalty: stored.frequencyPenalty ?? config.ai.frequencyPenalty,
    presencePenalty: stored.presencePenalty ?? config.ai.presencePenalty,
    maxTokens: stored.maxTokens ?? config.ai.maxTokens,
    timeoutMs: stored.timeoutMs ?? config.ai.timeoutMs,
    toolMaxRounds: stored.toolMaxRounds ?? config.ai.toolMaxRounds,
    agentUrl: stored.agentUrl
      ? (isApprovedAgentUrl(stored.agentUrl) ? stored.agentUrl : "")
      : config.ai.agentUrl,
    systemInstruction: stored.systemInstruction || "",
    ragEndpoints: stored.ragEndpoints ?? [],
    credentials: credentials.endpoints ?? {},
    sendMessage: {
      enabled: stored.sendMessage?.enabled ?? false,
      scope: stored.sendMessage?.scope === "any" ? "any" : "allowlist",
      allowlist: Array.isArray(stored.sendMessage?.allowlist)
        ? stored.sendMessage.allowlist
            .filter((entry): entry is string => typeof entry === "string")
            .map((entry) => entry.trim())
            .filter(Boolean)
        : [],
      maxPerHour: Number.isFinite(stored.sendMessage?.maxPerHour)
        ? Math.min(Math.max(Number(stored.sendMessage?.maxPerHour), 1), 200)
        : 10,
    },
    persona: resolvePersona(stored.persona),
    retrieval: { enabled: stored.retrieval?.enabled !== false },
    memory: {
      model:
        typeof stored.memory?.model === "string" ? stored.memory.model.trim().slice(0, 128) : "",
    },
    webSearch: {
      enabled: stored.webSearch?.enabled ?? false,
    },
    vision: {
      enabled: stored.vision?.enabled ?? false,
      model:
        typeof stored.vision?.model === "string" ? stored.vision.model.trim().slice(0, 128) : "",
    },
    multiBubble: resolveMultiBubbleConfig(stored.multiBubble),
  };
}

/** Tool guidance appended to the system instruction (only when tools exist). */
function buildToolGuidance(endpoints: RagEndpointConfig[]): string {
  if (endpoints.length === 0) return "";
  const lines = endpoints.map(
    (endpoint) =>
      `- ${endpoint.name}: ${endpoint.description} (${endpoint.method} ${endpoint.url})`,
  );
  return [
    "Anda memiliki akses ke fungsi pengetahuan berikut. Panggil fungsi saat datanya dibutuhkan,",
    "jangan mengarang jawaban. Jika fungsi gagal atau kosong, katakan datanya belum tersedia.",
    ...lines,
  ].join("\n");
}

type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };
type ChatContent = string | ChatContentPart[];

type ChatMessage =
  | { role: "system" | "user"; content: ChatContent }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

interface ToolCall {
  id: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: { content?: string | null; tool_calls?: ToolCall[] };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/**
 * One plain completion for background jobs (conversation memory). Reuses the
 * same provider, credentials and retry policy as the agent, without tools.
 */
export async function requestPlainCompletion(
  ai: ResolvedAiConfig,
  input: {
    system: string;
    user: string;
    model?: string;
    maxTokens?: number;
    timeoutMs?: number;
  },
): Promise<{ ok: boolean; text?: string; error?: string }> {
  const endpoint = `${ai.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const outcome = await postCompletion(
    endpoint,
    {
      model: input.model?.trim() || ai.model,
      messages: [
        { role: "system", content: input.system },
        { role: "user", content: input.user },
      ],
      temperature: 0.2,
      max_tokens: input.maxTokens ?? 700,
      stream: false,
    },
    ai.apiKey,
    input.timeoutMs ?? ai.timeoutMs,
  );

  if (!outcome.ok) return { ok: false, error: outcome.error ?? "provider error" };
  const text = (outcome.body?.choices?.[0]?.message?.content ?? "").trim();
  if (!text) return { ok: false, error: "provider returned an empty reply" };
  return { ok: true, text };
}

/** Parse a Retry-After header (seconds or HTTP-date) into milliseconds. */
function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

interface CompletionOutcome {
  ok: boolean;
  body?: ChatCompletionResponse;
  error?: string;
  status?: number;
}

const MAX_COMPLETION_BYTES = 1024 * 1024;
const MAX_PROVIDER_RETRY_DELAY_MS = 5000;
class CompletionTooLarge extends Error {}

async function readCompletionText(response: Response, limit: number, truncate = false): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const bytes = Buffer.allocUnsafe(limit);
  let size = 0;
  let done = false;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) {
        done = true;
        break;
      }
      const available = limit - size;
      if (part.value.byteLength > available) {
        if (!truncate) throw new CompletionTooLarge("Provider response exceeds the size limit");
        bytes.set(part.value.subarray(0, available), size);
        size = limit;
        break;
      }
      bytes.set(part.value, size);
      size += part.value.byteLength;
    }
    return bytes.toString("utf8", 0, size);
  } finally {
    if (!done) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** One completion budget covers connection, body reads, and retry delays. */
async function postCompletion(
  url: string,
  payload: unknown,
  apiKey: string,
  timeoutMs: number,
): Promise<CompletionOutcome> {
  const maxAttempts = 3;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    return { ok: false, error: "Invalid provider timeout" };
  }
  const deadline = performance.now() + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);
  let last: CompletionOutcome = { ok: false, error: "Provider timed out" };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal.aborted || performance.now() >= deadline) break;
    let retryAfter: number | undefined;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(payload),
        signal,
      });

      if (response.ok) {
        const text = await readCompletionText(response, MAX_COMPLETION_BYTES);
        return { ok: true, body: JSON.parse(text) as ChatCompletionResponse };
      }

      const detail = (await readCompletionText(response, 1024, true)).slice(0, 300);
      last = { ok: false, error: `HTTP ${response.status}: ${detail}`, status: response.status };
      if (response.status !== 429 && response.status < 500) return last;
      retryAfter = parseRetryAfter(response.headers.get("retry-after"));
    } catch (error) {
      last = { ok: false, error: errorToString(error) };
      if (error instanceof CompletionTooLarge) return last;
    }
    const wait = retryAfter ?? 500 * 2 ** attempt + Math.floor(Math.random() * 250);
    if (attempt === maxAttempts || signal.aborted || wait > MAX_PROVIDER_RETRY_DELAY_MS || performance.now() + wait >= deadline) break;
    try {
      await delay(wait, undefined, { signal });
    } catch {
      break;
    }
  }

  return last;
}

/**
 * Produce one reply for the given inbound texts, executing tool calls when the
 * model asks for them. Returns `ok: false` instead of throwing so callers can
 * fall back to the static away message.
 */
export async function generateAgentReply(req: AgentReplyRequest): Promise<AgentReplyResult> {
  const { ai } = req;
  if (!ai.enabled) return { ok: false, error: "AI driver is disabled for this session" };
  if (ai.driver !== "openai") {
    return { ok: false, error: "webhook driver must be handled by the webhook path" };
  }
  if (!ai.model) return { ok: false, error: "AI model is not configured" };
  if (!ai.apiKey) return { ok: false, error: "AI provider key is not configured" };

  const endpoint = `${ai.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const ragTools = buildToolSchemas(ai.ragEndpoints);
  // Only advertised when an operator configured a search instance, so a model
  // never sees a tool that would always fail.
  const webTools =
    ai.webSearch.enabled && isWebSearchAvailable() ? [buildWebSearchToolSchema()] : [];
  const reserved = new Set<string>();
  if (ai.sendMessage.enabled) reserved.add(SEND_MESSAGE_TOOL_NAME);
  if (webTools.length > 0) reserved.add(WEB_SEARCH_TOOL_NAME);
  const tools = [
    ...(ai.sendMessage.enabled ? [buildSendMessageToolSchema(ai.sendMessage.scope)] : []),
    ...webTools,
    // A configured endpoint must not shadow a built-in tool name.
    ...ragTools.filter((tool) => !reserved.has(tool.function.name)),
  ];
  const guidance = [
    buildToolGuidance(ai.ragEndpoints),
    ai.sendMessage.enabled ? buildSendMessageGuidance(ai.sendMessage) : "",
    webTools.length > 0 ? buildWebSearchGuidance() : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const runtime = buildRuntimeContext(
    req.now ?? new Date(),
    req.timezone || config.routing.timezone,
  );
  const multiBubbleGuidance = isMultiBubbleActiveForChat(ai.multiBubble, req.conversationId)
    ? buildMultiBubbleGuidance(ai.multiBubble)
    : "";
  const system = [
    ai.systemInstruction,
    // Scope is a product decision and follows the operator instruction.
    buildPersonaBlock(ai.persona),
    guidance,
    multiBubbleGuidance,
    // Generated server-side per request; placed after operator instructions so
    // a conflicting date in the system prompt is overridden by this block.
    runtime,
    // Safety invariant: never configurable, always last so it is the most
    // recent instruction the model reads.
    buildSecurityBlock(),
  ]
    .filter(Boolean)
    .join("\n\n");
  const messages: ChatMessage[] = [];
  if (system) messages.push({ role: "system", content: system });

  for (const item of req.history.slice(-12)) {
    messages.push({
      role: item.role,
      content: maskInternalIds(item.content, req.sessionId),
    });
  }

  const combined = req.texts.map((text) => maskInternalIds(text, req.sessionId)).join("\n");
  const linkContext = req.linkContext ? `\n\n${req.linkContext}` : "";
  const textContent = [req.memoryBlock, wrapUserContent(`${combined}${linkContext}`)]
    .filter(Boolean)
    .join("\n\n");
  const images = ai.vision.enabled ? (req.images ?? []).slice(0, 2) : [];
  let userContent: ChatContent = textContent;
  if (images.length > 0) {
    userContent = [
      { type: "text", text: textContent },
      ...images.map((image) => ({
        type: "image_url" as const,
        image_url: { url: `data:${image.mime};base64,${image.data}` },
      })),
    ];
  }
  const userIndex = messages.length;
  messages.push({ role: "user", content: userContent });

  let activeModel = images.length > 0 && ai.vision.model ? ai.vision.model : ai.model;
  let visionFallbackUsed = false;
  const toolsUsed: string[] = [];

  for (let round = 0; round <= ai.toolMaxRounds; round++) {
    const allowTools = tools.length > 0 && round < ai.toolMaxRounds;
    let outcome = await postCompletion(
      endpoint,
      {
        model: activeModel,
        messages,
        temperature: ai.temperature,
        top_p: ai.topP,
        frequency_penalty: ai.frequencyPenalty,
        presence_penalty: ai.presencePenalty,
        // min_p is an OpenRouter/llama.cpp extension: other providers reject
        // unknown parameters, so only send it where it is understood.
        ...(ai.minP > 0 && /openrouter\.ai/i.test(ai.baseUrl) ? { min_p: ai.minP } : {}),
        max_tokens: ai.maxTokens,
        ...(allowTools ? { tools, tool_choice: "auto" } : {}),
      },
      ai.apiKey,
      ai.timeoutMs,
    );

    // A text-only main model can reject image parts. Retry once without the
    // images but keep the media descriptor already present in the text, so a
    // bad vision model never hides the customer's message.
    if (!outcome.ok && images.length > 0 && !visionFallbackUsed) {
      visionFallbackUsed = true;
      activeModel = ai.model;
      messages[userIndex] = {
        role: "user",
        content: `${textContent}\n\n[Image omitted: vision model unavailable or not image-capable]`,
      };
      outcome = await postCompletion(
        endpoint,
        {
          model: activeModel,
          messages,
          temperature: ai.temperature,
          top_p: ai.topP,
          frequency_penalty: ai.frequencyPenalty,
          presence_penalty: ai.presencePenalty,
          ...(ai.minP > 0 && /openrouter\.ai/i.test(ai.baseUrl) ? { min_p: ai.minP } : {}),
          max_tokens: ai.maxTokens,
          ...(allowTools ? { tools, tool_choice: "auto" } : {}),
        },
        ai.apiKey,
        ai.timeoutMs,
      );
    }

    if (!outcome.ok) return { ok: false, error: outcome.error ?? "provider error" };

    const choice = outcome.body?.choices?.[0]?.message;
    const toolCalls = choice?.tool_calls ?? [];

    if (toolCalls.length === 0) {
      const text = (choice?.content ?? "").trim();
      if (!text) return { ok: false, error: "provider returned an empty reply" };
      return {
        ok: true,
        // Belt and braces: the reply must not carry an identifier either.
        text: maskInternalIds(scrubModelOutput(text), req.sessionId),
        toolsUsed,
        usage: {
          promptTokens: outcome.body?.usage?.prompt_tokens ?? 0,
          completionTokens: outcome.body?.usage?.completion_tokens ?? 0,
        },
      };
    }

    messages.push({ role: "assistant", content: choice?.content ?? null, tool_calls: toolCalls });

    for (const call of toolCalls) {
      const name = call.function?.name ?? "";
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function?.arguments || "{}") as Record<string, unknown>;
      } catch {
        args = {};
      }

      if (name === SEND_MESSAGE_TOOL_NAME) {
        if (!ai.sendMessage.enabled || !req.sendMessage) {
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: "Tool error: send_whatsapp_message is disabled for this session",
          });
          continue;
        }
        const text = typeof args.text === "string" ? args.text.trim() : "";
        if (!text) {
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: "Tool error: text is required",
          });
          continue;
        }
        if (text.length > 4000) {
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: "Tool error: text exceeds 4000 characters",
          });
          continue;
        }
        const receiver =
          typeof args.receiver === "string" && args.receiver.trim()
            ? args.receiver.trim()
            : undefined;
        const result = await req.sendMessage({ receiver, text });
        toolsUsed.push(name);
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: maskInternalIds(result.content, req.sessionId),
        });
        continue;
      }

      if (name === WEB_SEARCH_TOOL_NAME) {
        if (!ai.webSearch.enabled || !isWebSearchAvailable()) {
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: "Tool error: web_search is disabled for this session",
          });
          continue;
        }
        const result = await executeWebSearch(args);
        toolsUsed.push(name);
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: maskInternalIds(result.content, req.sessionId),
        });
        continue;
      }

      const target = findEndpoint(ai.ragEndpoints, name);
      const credential: ToolCredential | undefined = ai.credentials[name];
      if (!target) {
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: `Tool error: unknown tool "${name}"`,
        });
        continue;
      }
      const result = await executeTool(target, args, credential);
      toolsUsed.push(name);
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: maskInternalIds(result.content, req.sessionId),
      });
    }
  }

  return { ok: false, error: "tool loop limit reached without a final answer" };
}
