import { expect, test } from "bun:test";
import config from "@/config";
import { collectLinkContext } from "@/services/linkPreview";
import { executeTool } from "@/services/ragTools";

const endpoint = { name: "lookup", description: "Fixture endpoint", method: "GET" } as const;

test("RAG only reaches approved internal origins, does not follow redirects, and bounds returned text", async () => {
  const original = { ...config.ai };
  const seen: Array<{ path: string; auth: string | null }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      seen.push({ path, auth: request.headers.get("authorization") });
      if (path === "/redirect")
        return new Response(null, { status: 302, headers: { Location: "/next" } });
      return new Response("x".repeat(128 * 1024));
    },
  });
  const url = (path: string) => new URL(path, server.url).href;
  const credential = { headers: { Authorization: "Bearer fixture-only" } };
  try {
    config.ai.toolBlockInternal = true;
    config.ai.toolInternalOrigins = [];
    expect((await executeTool({ ...endpoint, url: url("/data") }, {}, credential)).ok).toBe(false);
    expect(seen).toEqual([]);
    config.ai.toolInternalOrigins = [server.url.origin];
    expect(
      await executeTool({ ...endpoint, url: url("/data"), maxResponseChars: 12 }, {}, credential),
    ).toEqual({
      ok: true,
      content: "xxxxxxxxxxxx…[truncated]",
    });
    expect(await executeTool({ ...endpoint, url: url("/redirect") }, {}, credential)).toEqual({
      ok: false,
      content: "Tool error: redirect not followed",
    });
    config.ai.linkPreviewsEnabled = true;
    expect(await collectLinkContext([url("/preview")])).toBe("");
    expect(seen).toEqual([
      { path: "/data", auth: "Bearer fixture-only" },
      { path: "/redirect", auth: "Bearer fixture-only" },
    ]);
  } finally {
    server.stop(true);
    Object.assign(config.ai, original);
  }
});
