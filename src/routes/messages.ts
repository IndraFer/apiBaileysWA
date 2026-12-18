/**
 * Unified send endpoint for third-party integrations.
 *
 * POST /messages — one request shape for text, image, document and location.
 * Authentication uses the API key middleware; keys can be scoped to sessions.
 *
 * Failures are never silent: every rejection returns a machine-readable `code`,
 * the offending `field`, an actionable `hint`, a `retryable` flag and the same
 * `requestId` recorded in the audit log. That lets a calling LLM correct itself
 * instead of retrying blindly.
 */
import { createHash } from "node:crypto";
import { type Context, Hono } from "hono";
import config from "@/config";
import { success } from "@/lib/response";
import { isValidSessionId } from "@/lib/sessionId";
import { type AuthData, enforcedAuthMiddleware } from "@/middleware/auth";
import { apiKeyRateLimit, getClientIp, sendRateLimit } from "@/middleware/rateLimit";
import { unifiedSendJsonSchema, unifiedSendSchema } from "@/schemas/message";
import { maskReceiver, recordApiCall } from "@/services/apiAuditLog";
import { MessageSendError, sendUnifiedMessage, withTimeout } from "@/services/messageSender";

const messageRoutes = new Hono();

// Public schema discovery for LLM tool definitions. Registered before the auth
// middleware so an integrator can fetch the contract without a key.
messageRoutes.get("/schema", (c) => c.json(unifiedSendJsonSchema));

/** Context accessor keeps the route independent of Hono env generics. */
function authPayload(c: Context): AuthData | undefined {
  return c.get("auth") as AuthData | undefined;
}

interface FailureExtra {
  status: number;
  code: string;
  message: string;
  requestId: string;
  field?: string;
  hint?: string;
  details?: Record<string, unknown>;
  retryable?: boolean;
}

function failure(c: Context, extra: FailureExtra) {
  c.header("x-request-id", extra.requestId);
  return c.json(
    {
      success: false,
      code: extra.code,
      message: extra.message,
      field: extra.field,
      hint: extra.hint,
      details: extra.details,
      retryable: extra.retryable ?? (extra.status === 409 || extra.status >= 500),
      requestId: extra.requestId,
    },
    extra.status as 400,
  );
}

messageRoutes.use("*", enforcedAuthMiddleware);

const inFlight = new Map<string, number>();
const IDEMPOTENCY_TTL_MS = 15 * 60_000;
const MAX_IDEMPOTENCY_KEYS = 4096;
type SendResult = Awaited<ReturnType<typeof sendUnifiedMessage>>;
interface SendRecord {
  digest: string;
  expiresAt?: number;
  result?: SendResult;
  failed?: boolean;
}
const sends = new Map<string, SendRecord>();

function acquireSlot(session: string): boolean {
  const current = inFlight.get(session) ?? 0;
  if (current >= config.send.maxConcurrent) return false;
  inFlight.set(session, current + 1);
  return true;
}

function releaseSlot(session: string): void {
  const current = inFlight.get(session) ?? 0;
  if (current <= 1) inFlight.delete(session);
  else inFlight.set(session, current - 1);
}

messageRoutes.post("/", apiKeyRateLimit, sendRateLimit, async (c) => {
  const startedAt = Date.now();
  const auth = authPayload(c);
  const requestId =
    c.req.header("x-request-id") ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const rawBody = await c.req.text().catch(() => "");
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    body = {};
  }

  const audit = (
    status: number,
    info: { session?: string | null; receiver?: string | null; type: string },
  ) => {
    recordApiCall({
      timestamp: new Date().toISOString(),
      requestId,
      keyId: auth?.keyId ?? null,
      keyLabel: auth?.label ?? null,
      session: info.session ?? null,
      receiver: info.receiver ? maskReceiver(String(info.receiver)) : null,
      type: info.type,
      status,
      latencyMs: Date.now() - startedAt,
      ip: getClientIp(c),
      body: config.auditLog.body ? rawBody.slice(0, 2000) : undefined,
    });
  };

  const parsed = unifiedSendSchema.safeParse(body);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      field: issue.path.join(".") || "body",
      message: issue.message,
    }));
    const first = issues[0];
    audit(400, { type: "unknown" });

    return failure(c, {
      status: 400,
      code: "INVALID_REQUEST",
      message: first?.message ?? "Invalid request body",
      field: first?.field,
      hint: "Required fields depend on `type`: text → messages; image/document → media.url; location → location.latitude and location.longitude. See the README section 'Unified send'.",
      details: { issues },
      requestId,
    });
  }

  const input = parsed.data;
  const session = auth?.sessions?.length === 1 ? auth.sessions[0] : undefined;
  if (!session || !isValidSessionId(session)) {
    audit(403, { receiver: input.receiver, type: input.type });
    return failure(c, {
      status: 403,
      code: "SESSION_KEY_REQUIRED",
      message: "This endpoint requires an API key scoped to one session",
      hint: "Create a key for the sending session in Dashboard → REST API.",
      requestId,
    });
  }

  const key = c.req.header("Idempotency-Key");
  const auditInfo = { session, receiver: input.receiver, type: input.type };
  const reject = (extra: Omit<FailureExtra, "requestId">) => {
    audit(extra.status, auditInfo);
    return failure(c, { ...extra, requestId });
  };
  if (key !== undefined && !/^[A-Za-z0-9._~-]{1,128}$/.test(key)) {
    return reject({
      status: 400,
      code: "INVALID_IDEMPOTENCY_KEY",
      message:
        "Idempotency-Key must contain 1–128 letters, digits, dots, underscores, tildes, or hyphens.",
    });
  }
  const recordKey =
    key === undefined ? undefined : JSON.stringify([session, auth?.keyId ?? null, key]);
  const digest = recordKey ? createHash("sha256").update(rawBody).digest("hex") : "";
  if (recordKey) {
    const now = Date.now();
    const previous = sends.get(recordKey);
    if (previous?.expiresAt !== undefined && previous.expiresAt <= now) sends.delete(recordKey);
    else if (previous) {
      if (previous.digest !== digest)
        return reject({
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          message: "Idempotency-Key was already used for a different request",
          retryable: false,
        });
      if (previous.result) {
        audit(200, auditInfo);
        return success(c, previous.result, "Message sent successfully");
      }
      if (previous.failed)
        return reject({
          status: 500,
          code: "SEND_FAILED",
          message: "The original send failed with unknown delivery status",
          retryable: false,
          details: { delivery: "unknown" },
        });
      return reject({
        status: 409,
        code: "SEND_PENDING",
        message: "The original send is still in flight",
        hint: "Repeat with the same Idempotency-Key to check its result.",
        retryable: true,
        details: { delivery: "pending" },
      });
    }
    if (sends.size >= MAX_IDEMPOTENCY_KEYS) {
      for (const [id, value] of sends) {
        if (value.expiresAt !== undefined && value.expiresAt <= now) sends.delete(id);
      }
      if (sends.size >= MAX_IDEMPOTENCY_KEYS)
        return reject({
          status: 429,
          code: "IDEMPOTENCY_CAPACITY",
          message: "Too many sends are being tracked",
          retryable: true,
        });
    }
  }

  try {
    if (!acquireSlot(session)) {
      audit(429, { session, receiver: input.receiver, type: input.type });
      return failure(c, {
        status: 429,
        code: "SESSION_BUSY",
        message: `Session "${session}" already has ${config.send.maxConcurrent} sends in flight`,
        hint: "Retry after a short delay; consider queueing sends on your side instead of firing them concurrently.",
        details: { session, maxConcurrent: config.send.maxConcurrent },
        retryable: true,
        requestId,
      });
    }

    const record: SendRecord | undefined = recordKey ? { digest } : undefined;
    if (recordKey && record) sends.set(recordKey, record);
    const abort = new AbortController();
    const operation = sendUnifiedMessage(session, input, abort.signal)
      .then(
        (data) => {
          if (record) record.result = data;
          return data;
        },
        (error: unknown) => {
          if (record && recordKey) {
            // Typed send errors are raised before handing a message to the socket.
            if (error instanceof MessageSendError) sends.delete(recordKey);
            else record.failed = true;
          }
          throw error;
        },
      )
      .finally(() => {
        if (record) record.expiresAt = Date.now() + IDEMPOTENCY_TTL_MS;
        releaseSlot(session);
      });
    const data = await withTimeout(operation, config.send.timeoutMs, abort);
    audit(200, { session, receiver: data.to, type: input.type });
    return success(c, data, "Message sent successfully");
  } catch (err) {
    if (err instanceof MessageSendError) {
      audit(err.status, { session, receiver: input.receiver, type: input.type });

      return failure(c, {
        status: err.status,
        code: err.code,
        message: err.message,
        field: err.field,
        hint: err.hint,
        details: err.details,
        retryable: err.retryable,
        requestId,
      });
    }

    audit(500, { session, receiver: input.receiver, type: input.type });
    return failure(c, {
      status: 500,
      code: "SEND_FAILED",
      message: "Failed to send message; delivery is unknown",
      hint: "Check delivery before resubmitting. Share this requestId with the administrator if needed.",
      details: { session, type: input.type, delivery: "unknown" },
      retryable: false,
      requestId,
    });
  }
});

export default messageRoutes;
