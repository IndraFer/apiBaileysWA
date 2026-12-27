import { expect, spyOn, test } from "bun:test";
import { createServer } from "node:http";
import { strToU8, zipSync } from "fflate";
import sharp from "sharp";
import app from "@/app";
import connectionManager from "@/baileys/connectionManager";
import config from "@/config";
import * as apiKeys from "@/services/apiKeys";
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

test("unified send verifies file bytes before sending and uses the detected MIME", async () => {
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "white" } }).png().toBuffer();
  const jpeg = await sharp(png).jpeg().toBuffer();
  const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n0\n%%EOF\n");
  const officeMime = "application/vnd.openxmlformats-officedocument";
  const office = (part: string, mainType: string, padding = "") => Buffer.from(zipSync({
    "[Content_Types].xml": strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/${part}" ContentType="${mainType}"/>${padding}</Types>`),
    "_rels/.rels": strToU8("<Relationships/>"),
    [part]: strToU8("<Fixture/>"),
  }));
  const zip = Buffer.from(zipSync({ "notes.txt": strToU8("Archive fixture") }));
  const svg = Buffer.from('<?xml version="1.0"?>\n<!-- fixture -->\n<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
  const text = Buffer.from("Fixture text, not a PDF.");
  const files = new Map<string, Buffer>(Object.entries({
    pdf, png, jpeg, zip, svg, text,
    gif: await sharp(png).gif().toBuffer(),
    webp: await sharp(png).webp().toBuffer(),
    docx: office("word/document.xml", `${officeMime}.wordprocessingml.document.main+xml`),
    xlsx: office("xl/workbook.xml", `${officeMime}.spreadsheetml.sheet.main+xml`),
    pptx: office("ppt/presentation.xml", `${officeMime}.presentationml.presentation.main+xml`),
    otherOfficeZip: office("xl/workbook.xml", "application/vnd.ms-excel.sheet.macroEnabled.main+xml"),
    commentedOfficeZip: office("xl/workbook.xml", "application/xml", `<!-- <Override PartName="/xl/workbook.xml" ContentType="${officeMime}.spreadsheetml.sheet.main+xml"/> -->`),
    "oversized-manifest": office("xl/workbook.xml", `${officeMime}.spreadsheetml.sheet.main+xml`, " ".repeat(128 * 1024)),
    "too-many-entries": Buffer.from(zipSync(Object.fromEntries(
      Array.from({ length: 4097 }, (_, index) => [`${index}.txt`, new Uint8Array(0)]),
    ), { level: 0 })),
    broken: png.subarray(0, 24),
    "truncated-pdf": pdf.subarray(0, -6),
    "truncated-zip": zip.subarray(0, -6),
    "not-svg": Buffer.from('<html><svg xmlns="http://www.w3.org/2000/svg"/></html>'),
  }));
  const server = createServer((req, res) => {
    // Host metadata is not evidence of the downloaded file's type.
    const body = files.get(req.url?.slice(1) ?? "") ?? text;
    res.writeHead(200, { "Content-Type": "application/pdf" }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const sessionId = "fixture-unified-file";
  const socket = { async sendMessage(_jid: string, _content: unknown): Promise<{ key: { id: string } }> {
    return { key: { id: "fixture" } };
  } };
  const deliver = spyOn(socket, "sendMessage");
  const auth = spyOn(apiKeys, "findApiKeyByToken").mockImplementation(async (key) =>
    key === "fixture-file-token" ? { id: "fixture-file", label: "fixture", role: "user", sessions: [sessionId] } : null);
  const status = spyOn(connectionManager, "getSessionStatus").mockReturnValue({ exists: true, connected: true, qrCode: null, user: null });
  // SAFETY: The fixture supplies the connection methods used by unified send.
  const connection = spyOn(connectionManager, "getSession").mockReturnValue({
    isOnWhatsApp: async () => true, sendMessage: deliver,
  } as unknown as ReturnType<typeof connectionManager.getSession>);
  const original = config.media.blockInternal;
  config.media.blockInternal = false;
  // Exercise the real route without exhausting the per-IP send quota in this format matrix.
  let calls = 0;
  const send = (path: string, type: string, file: string, media: Record<string, string> = {}) =>
    app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": "fixture-file-token" },
      body: JSON.stringify({ receiver: "628123450099", type, media: { url: `${url}/${file}`, ...media } }),
    }, { incoming: { socket: { remoteAddress: `192.0.2.${74 + Math.floor(calls++ / 16)}` } } });
  try {
    const api = "/api/v1/messages";
    for (const [type, file, media, code] of [
      ["document", "text", { mimetype: "application/pdf", filename: "claim.pdf" }, "MEDIA_TYPE_UNSUPPORTED"],
      ["image", "pdf", {}, "MEDIA_TYPE_UNSUPPORTED"],
      ["image", "broken", {}, "MEDIA_TYPE_UNSUPPORTED"],
      ["document", "truncated-pdf", {}, "MEDIA_TYPE_UNSUPPORTED"],
      ["document", "pdf", { mimetype: "image/jpeg" }, "MEDIA_MIME_MISMATCH"],
      ["document", "pdf", { filename: "claim.jpg" }, "MEDIA_FILENAME_INVALID"],
      ["document", "pdf", { filename: "../claim.pdf" }, "MEDIA_FILENAME_INVALID"],
    ] as const) {
      const result = await send(api, type, file, media);
      expect(result.status).toBe(415);
      expect(await result.json()).toMatchObject({ code, retryable: false });
    }
    expect((await send(api, "document", "pdf", { filename: "  " })).status).toBe(400);
    expect(deliver).not.toHaveBeenCalled();
    expect((await send(api, "document", "pdf", { filename: "Invoice" })).status).toBe(200);
    expect(deliver.mock.calls[0][1]).toMatchObject({ document: pdf, fileName: "Invoice.pdf", mimetype: "application/pdf" });
    expect((await send("/messages", "image", "png")).status).toBe(200);
    expect(deliver.mock.calls[1][1]).toMatchObject({ image: png, mimetype: "image/png" });
    expect((await send(api, "image", "jpeg", { mimetype: "IMAGE/JPEG" })).status).toBe(200);
    expect(deliver.mock.calls[2][1]).toMatchObject({ image: jpeg, mimetype: "image/jpeg" });
    expect((await send(api, "document", "jpeg", { filename: "Photo.JPEG" })).status).toBe(200);
    expect(deliver.mock.calls[3][1]).toMatchObject({ document: jpeg, mimetype: "image/jpeg", fileName: "Photo.JPEG" });

    deliver.mockClear();
    for (const [file, mimetype, extension] of [
      ["docx", `${officeMime}.wordprocessingml.document`, "docx"],
      ["xlsx", `${officeMime}.spreadsheetml.sheet`, "xlsx"],
      ["pptx", `${officeMime}.presentationml.presentation`, "pptx"],
      ["zip", "application/zip", "zip"],
      ["otherOfficeZip", "application/zip", "zip"],
      ["commentedOfficeZip", "application/zip", "zip"],
      ["svg", "image/svg+xml", "svg"],
      ["gif", "image/gif", "gif"],
      ["webp", "image/webp", "webp"],
    ]) {
      expect((await send(api, "document", file)).status).toBe(200);
      expect(deliver.mock.lastCall?.[1]).toMatchObject({
        document: files.get(file), mimetype, fileName: `document.${extension}`,
      });
    }
    const opaqueMime = "application/octet-stream";
    expect((await send(api, "document", "text", { mimetype: opaqueMime, filename: "notes.txt" })).status).toBe(200);
    expect(deliver.mock.lastCall?.[1]).toMatchObject({ document: text, mimetype: opaqueMime, fileName: "notes.txt" });
    expect((await send(api, "document", "text", { mimetype: opaqueMime })).status).toBe(200);
    expect(deliver.mock.lastCall?.[1]).toMatchObject({ document: text, mimetype: opaqueMime, fileName: "document.bin" });

    deliver.mockClear();
    for (const [type, file, media, code] of [
      ["document", "zip", { mimetype: `${officeMime}.spreadsheetml.sheet` }, "MEDIA_MIME_MISMATCH"],
      ["document", "xlsx", { filename: "report.zip" }, "MEDIA_FILENAME_INVALID"],
      ["document", "truncated-zip", { mimetype: opaqueMime }, "MEDIA_TYPE_UNSUPPORTED"],
      ["document", "oversized-manifest", { mimetype: opaqueMime }, "MEDIA_TYPE_UNSUPPORTED"],
      ["document", "too-many-entries", {}, "MEDIA_TYPE_UNSUPPORTED"],
      ["document", "not-svg", { mimetype: "image/svg+xml" }, "MEDIA_TYPE_UNSUPPORTED"],
      ["image", "svg", {}, "MEDIA_TYPE_UNSUPPORTED"],
      ["image", "text", { mimetype: opaqueMime }, "MEDIA_TYPE_UNSUPPORTED"],
      ["document", "text", {}, "MEDIA_TYPE_UNSUPPORTED"],
      ["document", "text", { mimetype: opaqueMime, filename: "notes.PDF" }, "MEDIA_FILENAME_INVALID"],
    ] as const) {
      const result = await send(api, type, file, media);
      expect(result.status).toBe(415);
      expect(await result.json()).toMatchObject({ code, retryable: false });
    }
    expect(deliver).not.toHaveBeenCalled();
  } finally {
    config.media.blockInternal = original;
    auth.mockRestore();
    status.mockRestore();
    connection.mockRestore();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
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
