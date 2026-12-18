import { expect, test } from "bun:test";
import { createServer } from "node:http";
import config from "@/config";
import { outboundMessageSchema } from "@/schemas/chat";
import { fetchOutboundMedia, prepareOutboundMessage } from "@/services/outboundMedia";

test("public message input uses explicit content and URL-only media sources", () => {
  expect(outboundMessageSchema.safeParse({ text: "Hello", mentions: ["123@lid"] }).success).toBe(
    true,
  );
  expect(
    outboundMessageSchema.safeParse({ image: { url: "https://example.invalid/image.png" } })
      .success,
  ).toBe(true);
  expect(outboundMessageSchema.safeParse({ image: { url: "fixture.png" } }).success).toBe(false);
  expect(outboundMessageSchema.safeParse({ image: { stream: {} } }).success).toBe(false);
  expect(outboundMessageSchema.safeParse({ text: "Hello", product: {} }).success).toBe(false);
  expect(
    outboundMessageSchema.safeParse({
      text: "Hello",
      document: { url: "https://example.invalid/file" },
    }).success,
  ).toBe(false);
});

test("media becomes bytes only after an allowed successful download", async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? "");
    if (req.url === "/redirect") return res.writeHead(302, { Location: "/file" }).end();
    if (req.url === "/large") return res.writeHead(200, { "Content-Length": 16_777_217 }).end();
    return res.end("fixture-media");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const url = `http://127.0.0.1:${address.port}`;
  const previous = config.media.blockInternal;
  try {
    config.media.blockInternal = true;
    await expect(fetchOutboundMedia(`${url}/file`)).rejects.toThrow("allowed HTTP(S)");
    expect(seen).toEqual([]);
    config.media.blockInternal = false;
    const media = { fileName: "fixture.txt", mimetype: "text/plain" };
    expect(await prepareOutboundMessage({ ...media, document: { url: `${url}/file` } })).toEqual({
      ...media,
      document: Buffer.from("fixture-media"),
    });
    await expect(fetchOutboundMedia(`${url}/redirect`)).rejects.toThrow("unavailable");
    await expect(fetchOutboundMedia(`${url}/large`)).rejects.toThrow("16 MiB");
    expect(seen).toEqual(["/file", "/redirect", "/large"]);
  } finally {
    config.media.blockInternal = previous;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
