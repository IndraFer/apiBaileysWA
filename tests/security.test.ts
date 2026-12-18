import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { decodeMetadataSecrets, encodeMetadataSecrets } from "@/baileys/authState/metadataSecrets";
import { readAgentReplyTokens } from "@/lib/agentTokens";
import { publicErrorMessage } from "@/lib/errorMessage";
import { isPathInside } from "@/lib/pathSafe";
import { isValidSessionId } from "@/lib/sessionId";
import { isPrivateAddress, validateOutboundUrl } from "@/lib/urlGuard";
import { activeWebhookSecrets } from "@/lib/webhookSecrets";
import { hashToken, keyAllowsSession } from "@/services/apiKeys";

test("agent reply credentials cannot be reused across sessions or reused as signing/global credentials", () => {
  expect(readAgentReplyTokens('{"session-a":"one","session-b":"two"}').size).toBe(2);
  expect(readAgentReplyTokens('{"session-a":"one","session-b":"one"}').size).toBe(0);
  expect(readAgentReplyTokens('{"session-a":"one"}', "one").size).toBe(0);
  expect(readAgentReplyTokens('{"session-a":null}').size).toBe(0);
});

describe("session id validation", () => {
  test("accepts the documented format", () => {
    for (const id of ["ROG8", "a", "a_b-1", "x".repeat(64)]) {
      expect(isValidSessionId(id)).toBe(true);
    }
  });

  test("rejects traversal, separators, dots and oversize ids", () => {
    for (const id of ["../x", "a/b", "a\\b", "a.b", "", "x".repeat(65), "../../etc"]) {
      expect(isValidSessionId(id)).toBe(false);
    }
  });
});

describe("outbound URL guard (SSRF)", () => {
  test("blocks private, loopback and link-local hosts", () => {
    for (const url of [
      "http://127.0.0.1:6379/",
      "http://localhost/",
      "http://192.168.1.4/x",
      "http://10.0.0.2/x",
      "http://172.16.0.1/x",
      "http://169.254.169.254/latest/meta-data",
    ]) {
      expect(validateOutboundUrl(url, { blockInternal: true })).not.toBeNull();
    }
  });

  test("allows public http(s) and blocks other schemes", () => {
    expect(validateOutboundUrl("https://example.com/file.pdf", { blockInternal: true })).toBeNull();
    expect(validateOutboundUrl("file:///etc/passwd", { blockInternal: true })).not.toBeNull();
    expect(validateOutboundUrl("gopher://example.com", { blockInternal: true })).not.toBeNull();
  });

  test("resolved private addresses are classified for DNS answers", () => {
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "172.20.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "fd00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
    ]) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) {
      expect(isPrivateAddress(ip)).toBe(false);
    }
  });

  test("internal hosts stay allowed when the block is disabled", () => {
    expect(validateOutboundUrl("http://127.0.0.1:11434/x", { blockInternal: false })).toBeNull();
  });
});

describe("path containment", () => {
  test("accepts children and rejects siblings/traversal", () => {
    expect(isPathInside("/srv/media", "/srv/media/a.png")).toBe(true);
    expect(isPathInside("/srv/media", "/srv/media")).toBe(true);
    expect(isPathInside("/srv/media", "/srv/media-evil/a.png")).toBe(false);
    expect(isPathInside("/srv/media", "/srv/other/a.png")).toBe(false);
    expect(isPathInside("/srv/media", "/srv/media/../../etc/passwd")).toBe(false);
  });
});

describe("5xx message sanitization", () => {
  test("hides internal errors only in production", () => {
    expect(publicErrorMessage("ENOENT /srv/sessions/md_x", 500, "production")).toBe(
      "Internal server error",
    );
    expect(publicErrorMessage("ENOENT /srv/sessions/md_x", 500, "development")).toContain("ENOENT");
    expect(publicErrorMessage("messages is required", 400, "production")).toBe(
      "messages is required",
    );
  });
});

describe("api key helpers", () => {
  test("hashes deterministically and never returns the token", () => {
    const hash = hashToken("wa_test");
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(hash).toBe(hashToken("wa_test"));
    expect(hash).not.toContain("wa_test");
  });

  test("scope matching", () => {
    expect(keyAllowsSession(["*"], "any")).toBe(true);
    expect(keyAllowsSession(["a"], "a")).toBe(true);
    expect(keyAllowsSession(["a"], "b")).toBe(false);
    expect(keyAllowsSession(undefined, "b")).toBe(true);
  });
});

describe("webhook delivery guard", () => {
  test("resolver rejects literal private hosts when blocking is on", async () => {
    const config = (await import("@/config")).default;
    const { resolveWebhookTarget } = await import("@/baileys/connection");
    const previous = config.webhook.blockInternal;
    config.webhook.blockInternal = true;
    try {
      expect(await resolveWebhookTarget("http://127.0.0.1/x")).toContain("Blocked");
      expect(await resolveWebhookTarget("http://10.1.2.3/x")).toContain("Blocked");
      expect(await resolveWebhookTarget("http://[::1]/x")).toContain("Blocked");
      expect(await resolveWebhookTarget("file:///fixture.txt")).toContain("protocol");
    } finally {
      config.webhook.blockInternal = previous;
    }
  });

  test("agent delivery sends a verifiable signature and no legacy secret headers", async () => {
    const config = (await import("@/config")).default;
    const { deliverWebhookOnce } = await import("@/baileys/connection");
    const previous = { ...config.webhook };
    config.webhook.includeToken = true;
    config.webhook.signatureMode = "off";
    config.webhook.blockInternal = false;
    const signingKey = "fixture-signing-key";
    let received: { headers: Headers; body: string } | undefined;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        received = { headers: request.headers, body: await request.text() };
        return new Response(null, { status: 204 });
      },
    });
    try {
      const delivered = await deliverWebhookOnce(server.url.href, { event: "message.inbound" }, signingKey, 3000, undefined, true);
      expect(delivered.ok).toBe(true);
      if (!received) throw new Error("Fixture did not receive the dispatch");
      const { headers, body } = received;
      expect(headers.has("Authorization")).toBe(false);
      expect(headers.has("x-webhook-secret")).toBe(false);
      const timestamp = headers.get("x-webhook-timestamp");
      const signature = createHmac("sha256", signingKey).update(`${timestamp}.${body}`).digest("hex");
      expect(headers.get("x-webhook-signature")).toBe(`sha256=${signature}`);
    } finally {
      server.stop(true);
      Object.assign(config.webhook, previous);
    }
  });

  test("a 3xx response is not followed", async () => {
    const config = (await import("@/config")).default;
    const { deliverWebhookOnce } = await import("@/baileys/connection");
    const previous = { ...config.webhook };
    const seen: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        seen.push(new URL(request.url).pathname);
        await request.text();
        return new Response(null, { status: 302, headers: { Location: "/other" } });
      },
    });
    try {
      config.webhook.blockInternal = true;
      config.webhook.internalOrigins = [];
      const target = new URL("/hook", server.url).href;
      expect((await deliverWebhookOnce(target, { probe: true }, "", 3000)).status).toBe(0);
      expect(seen).toEqual([]);
      config.webhook.internalOrigins = [server.url.origin];
      const result = await deliverWebhookOnce(target, { probe: true }, "", 3000);
      expect(result.ok).toBe(false);
      expect(result.status).toBe(302);
      expect(result.error).toBe("Redirect not followed");
      expect(seen).toEqual(["/hook"]);
    } finally {
      server.stop(true);
      Object.assign(config.webhook, previous);
    }
  });
});

describe("webhook secret at rest", () => {
  test("encrypts, decrypts and migrates legacy plaintext", () => {
    const previous = process.env.CONFIG_ENC_KEY;
    process.env.CONFIG_ENC_KEY = "unit-test-key";
    try {
      const stored = encodeMetadataSecrets({
        webhookSecret: "super-secret-value",
        webhookSecretPrevious: "old-secret-value",
        webhookUrl: "https://example.com/hook",
      });
      expect(typeof stored.webhookSecret).toBe("string");
      expect(stored.webhookSecret).not.toContain("super-secret-value");
      expect(stored.webhookSecretPrevious).not.toContain("old-secret-value");
      expect(decodeMetadataSecrets(stored).webhookSecret).toBe("super-secret-value");
      expect(decodeMetadataSecrets(stored).webhookSecretPrevious).toBe("old-secret-value");

      const legacy = decodeMetadataSecrets({ webhookSecret: "legacy-plain" });
      expect(legacy.webhookSecret).toBe("legacy-plain");
      expect(encodeMetadataSecrets(legacy).webhookSecret).not.toBe("legacy-plain");
    } finally {
      if (previous === undefined) delete process.env.CONFIG_ENC_KEY;
      else process.env.CONFIG_ENC_KEY = previous;
    }
  });

  test("falls back to a plain prefix without CONFIG_ENC_KEY", () => {
    const previous = process.env.CONFIG_ENC_KEY;
    delete process.env.CONFIG_ENC_KEY;
    try {
      const stored = encodeMetadataSecrets({ webhookSecret: "no-key" });
      expect(String(stored.webhookSecret)).toStartWith("plain:");
      expect(decodeMetadataSecrets(stored).webhookSecret).toBe("no-key");
    } finally {
      if (previous !== undefined) process.env.CONFIG_ENC_KEY = previous;
    }
  });
});

describe("rotation grace window", () => {
  test("previous secret stays primary until it expires, new one is secondary", () => {
    const now = 1_000_000;
    const active = activeWebhookSecrets(
      {
        webhookSecret: "new-secret",
        webhookSecretPrevious: "old-secret",
        webhookSecretPreviousExpiresAt: now + 60_000,
      },
      now,
    );
    expect(active.primary).toBe("old-secret");
    expect(active.secondary).toBe("new-secret");
    expect(active.previousValidUntil).toBe(now + 60_000);

    const after = activeWebhookSecrets(
      {
        webhookSecret: "new-secret",
        webhookSecretPrevious: "old-secret",
        webhookSecretPreviousExpiresAt: now + 60_000,
      },
      now + 60_001,
    );
    expect(after.primary).toBe("new-secret");
    expect(after.secondary).toBeUndefined();
  });

  test("no rotation means no previous secret and no expiry", () => {
    const active = activeWebhookSecrets({ webhookSecret: "only" }, 1_000);
    expect(active.primary).toBe("only");
    expect(active.secondary).toBeUndefined();
  });

  test("dual headers verify with old and new secrets respectively", async () => {
    const config = (await import("@/config")).default;
    const { buildWebhookHeaders } = await import("@/baileys/connection");
    const { createHmac } = await import("node:crypto");
    const previousMode = config.webhook.signatureMode;
    const previousToken = config.webhook.includeToken;
    config.webhook.signatureMode = "optional";
    config.webhook.includeToken = true;
    try {
      const body = JSON.stringify({ probe: true });
      const { headers, error } = buildWebhookHeaders("old-secret", body, "new-secret");
      expect(error).toBeUndefined();

      const hmac = (secret: string, timestamp: string) =>
        `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
      expect(headers["x-webhook-signature"]).toBe(
        hmac("old-secret", headers["x-webhook-timestamp"]),
      );
      expect(headers["x-webhook-signature-new"]).toBe(
        hmac("new-secret", headers["x-webhook-timestamp-new"]),
      );
      expect(headers["x-webhook-secret"]).toBe("old-secret");
      expect(headers["x-webhook-secret-new"]).toBe("new-secret");
    } finally {
      config.webhook.signatureMode = previousMode;
      config.webhook.includeToken = previousToken;
    }
  });
});
