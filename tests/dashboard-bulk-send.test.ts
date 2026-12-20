import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import app from "@/app";
import connectionManager from "@/baileys/connectionManager";
import config from "@/config";
import { setSessionAssignees } from "@/dashboard/auth";
import * as broadcastQueue from "@/services/broadcastQueue";
import { dashboardIdentityFixture } from "./support/dashboardIdentity";

const identity = dashboardIdentityFixture();
beforeEach(identity.start);
afterEach(identity.stop);

const draft = { messages: [{ receiver: "628111222333", message: { text: "Hello, fixture" } }] };
const testSession = () => `bulk_${randomUUID()}`;

function readProgress(sessionId: string, jobId: string, token?: string) {
  return app.request(`/dashboard/api/sessions/${sessionId}/broadcast/${jobId}`, {
    headers: token ? { Cookie: `wa_dashboard_session=${token}` } : {},
  });
}

function submit(sessionId: string, token: string, raw: string, ip: string, origin?: string) {
  return app.request(`/dashboard/api/sessions/${sessionId}/send-bulk`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Cookie: `wa_dashboard_session=${token}` } : {}),
      ...(origin ? { Origin: origin } : {}),
    },
    body: raw,
  }, { incoming: { socket: { remoteAddress: ip } } });
}

function mockQueue(online: boolean) {
  const status = spyOn(connectionManager, "getSessionStatus").mockReturnValue({
    exists: true, connected: online, user: null, qrCode: null,
  });
  const queue = spyOn(broadcastQueue, "createBroadcastJob").mockImplementation(async (sessionId, messages) => ({
    id: "bc_fixture", sessionId, messages, status: "pending", progress: 0,
    total: messages.length, errors: [], createdAt: Date.now(),
  }));
  return { queue, restore: () => { queue.mockRestore(); status.mockRestore(); } };
}

test("bulk dashboard send uses current role, session scope and same-origin cookie auth", async () => {
  const session = testSession();
  const helper = mockQueue(true);
  try {
    const [admin, manager, assistant] = await Promise.all([
      identity.sign("bulk-admin", "admin", "admin"),
      identity.sign("bulk-manager", "manager", "manager"),
      identity.sign("bulk-assistant", "assistant", "assistant"),
    ]);
    setSessionAssignees(session, ["bulk-manager", "bulk-assistant"]);
    const body = JSON.stringify(draft);
    const ip = "192.0.2.135";
    expect((await submit(session, "", body, ip)).status).toBe(401);
    expect((await submit(session, assistant, body, ip)).status).toBe(403);
    expect((await submit(testSession(), manager, body, ip)).status).toBe(403);
    expect((await submit(session, admin, body, ip, "https://untrusted.example.invalid")).status).toBe(403);
    expect(helper.queue).not.toHaveBeenCalled();

    for (const token of [admin, manager]) {
      const response = await submit(session, token, body, ip);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        success: true, data: { jobId: "bc_fixture", total: 1, status: "pending" },
      });
    }
    expect(helper.queue).toHaveBeenCalledTimes(2);
    expect(helper.queue).toHaveBeenLastCalledWith(session, draft.messages);
  } finally {
    helper.restore();
  }
});

test("bulk dashboard send rejects invalid rows, empty lists, custom delays and offline senders", async () => {
  const session = testSession();
  const helper = mockQueue(false);
  try {
    const admin = await identity.sign("bulk-admin", "admin", "admin");
    const cases = [
      "{",
      JSON.stringify({ messages: [] }),
      JSON.stringify({ messages: [{ receiver: "123456789@g.us", message: { text: "Hello" } }] }),
      JSON.stringify({ messages: [{ receiver: "628111222333", message: { text: "  " } }] }),
      JSON.stringify({ messages: [{ ...draft.messages[0], delay: 1 }] }),
      JSON.stringify({ messages: [{ receiver: "628111222333", message: { image: { url: "https://example.invalid/photo" } } }] }),
      JSON.stringify({ messages: Array.from({ length: 1001 }, () => draft.messages[0]) }),
      JSON.stringify({ messages: [{ receiver: "628111222333", message: { text: "x".repeat(2001) } }] }),
    ];
    // Isolate validation cases from the shared per-session/IP broadcast limiter.
    for (const [index, body] of cases.entries()) {
      expect((await submit(session, admin, body, `192.0.2.${136 + index}`)).status).toBe(400);
    }
    const offline = await submit(session, admin, JSON.stringify(draft), "192.0.2.145");
    expect(offline.status).toBe(409);
    expect(await offline.json()).toMatchObject({ success: false, code: "SESSION_NOT_CONNECTED" });
    expect(helper.queue).not.toHaveBeenCalled();
  } finally {
    helper.restore();
  }
});

test("dashboard bulk uses the broadcast rate limit and does not queue a sixth job", async () => {
  const session = testSession();
  const helper = mockQueue(true);
  try {
    const admin = await identity.sign("bulk-admin", "admin", "admin");
    for (let i = 0; i < 5; i++) {
      expect((await submit(session, admin, JSON.stringify(draft), "192.0.2.146")).status).toBe(200);
    }
    const limited = await submit(session, admin, JSON.stringify(draft), "192.0.2.146");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).not.toBeNull();
    expect(helper.queue).toHaveBeenCalledTimes(5);
  } finally {
    helper.restore();
  }
});

test("dashboard broadcast progress is count-only and requires the current bulk role and matching session", async () => {
  const session = testSession();
  const otherSession = testSession();
  const jobId = "bc_progress_fixture";
  const job: NonNullable<ReturnType<typeof broadcastQueue.getBroadcastJob>> = {
    id: jobId,
    sessionId: session,
    status: "running",
    progress: 2,
    total: 3,
    createdAt: Date.now(),
    messages: draft.messages,
    errors: [{ index: 0, receiver: draft.messages[0].receiver, error: "Private error detail" }],
  };
  const getJob = spyOn(broadcastQueue, "getBroadcastJob").mockImplementation((id) => id === jobId ? job : undefined);
  try {
    const [admin, manager, assistant] = await Promise.all([
      identity.sign("progress-admin", "admin", "admin"),
      identity.sign("progress-manager", "manager", "manager"),
      identity.sign("progress-assistant", "assistant", "assistant"),
    ]);
    setSessionAssignees(session, ["progress-manager", "progress-assistant"]);
    setSessionAssignees(otherSession, ["progress-manager"]);
    expect((await readProgress(session, jobId)).status).toBe(401);
    expect((await readProgress(session, jobId, assistant)).status).toBe(403);
    expect((await readProgress(testSession(), jobId, manager)).status).toBe(403);
    expect(getJob).not.toHaveBeenCalled();

    const missing = await readProgress(session, "bc_missing", manager);
    const wrongSession = await readProgress(otherSession, jobId, manager);
    expect(missing.status).toBe(404);
    expect(wrongSession.status).toBe(404);
    expect(await missing.json()).toMatchObject({ success: false, code: "BROADCAST_JOB_NOT_FOUND" });
    expect(await wrongSession.json()).toMatchObject({ success: false, code: "BROADCAST_JOB_NOT_FOUND" });

    // No live sender is needed to read aggregate progress.
    const running = await readProgress(session, jobId, manager);
    expect(running.status).toBe(200);
    expect(running.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await running.json()).toEqual({ success: true, data: { status: "running", processed: 2, total: 3, failed: 1 } });

    job.progress = 3;
    job.status = "completed";
    const complete = await readProgress(session, jobId, admin);
    expect(await complete.json()).toEqual({ success: true, data: { status: "completed", processed: 3, total: 3, failed: 1 } });

    setSessionAssignees(session, ["progress-assistant"]);
    const revoked = await readProgress(session, jobId, manager);
    expect(revoked.status).toBe(403);
    expect(await revoked.json()).toMatchObject({ success: false, code: "FORBIDDEN" });
  } finally {
    getJob.mockRestore();
  }
});

test("dashboard reports the queue's in-memory batch cap without creating a job", async () => {
  const session = testSession();
  const previous = config.broadcast.maxRecipientsNoRedis;
  const stored = config.redis.enabled;
  const status = spyOn(connectionManager, "getSessionStatus").mockReturnValue({
    exists: true, connected: true, user: null, qrCode: null,
  });
  try {
    config.redis.enabled = false;
    config.broadcast.maxRecipientsNoRedis = 1;
    const admin = await identity.sign("bulk-admin", "admin", "admin");
    const body = JSON.stringify({ messages: [...draft.messages, ...draft.messages] });
    const response = await submit(session, admin, body, "192.0.2.147");
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ message: "This broadcast has 2 recipients. Split it into batches of 1 or fewer." });
    expect(broadcastQueue.listBroadcastJobs(session)).toEqual([]);
  } finally {
    config.broadcast.maxRecipientsNoRedis = previous;
    config.redis.enabled = stored;
    status.mockRestore();
  }
});
