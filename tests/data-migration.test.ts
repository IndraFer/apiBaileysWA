import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import app from "@/app";
import { applyBackup, buildBackup } from "@/services/dataMigration";
import { dashboardIdentityFixture } from "./support/dashboardIdentity";

describe("backup export", () => {
  test("filename is timestamp-host-Backup and sortable", () => {
    const { filename, manifest } = buildBackup({});
    expect(filename).toMatch(/^\d{8}-\d{6}-[A-Za-z0-9._-]+-Backup\.zip$/);
    expect(manifest.version).toBe(1);
  });

  test("the manifest states what is deliberately excluded", () => {
    const { manifest } = buildBackup({});
    expect(manifest.includesDashboardUsers).toBe(false);
    expect(manifest.secrets).toBe("plaintext");
    expect(manifest.notes.join(" ")).toContain("Dashboard users are NOT included");
    expect(manifest.notes.join(" ")).toContain(".env is NOT included");
  });
});

test("dashboard restore accepts a supported archive only for an admin", async () => {
  const fixture = dashboardIdentityFixture();
  fixture.start();
  try {
    const admin = await fixture.sign("backup-admin", "backup-admin", "admin");
    const manager = await fixture.sign("backup-manager", "backup-manager", "manager");
    const restore = (token: string, version: number) => {
      const form = new FormData();
      const archive = zipSync({ "manifest.json": strToU8(JSON.stringify({ version })) });
      form.append(
        "file",
        new Blob([Buffer.from(archive)], { type: "application/zip" }),
        "backup.zip",
      );
      return app.request("/dashboard/api/data/import", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "x-forwarded-proto": "https" },
        body: form,
      });
    };
    expect((await restore(manager, 1)).status).toBe(403);
    const restored = await restore(admin, 1);
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ success: true, data: { files: 0, loaded: [] } });
    expect((await restore(admin, 2)).ok).toBe(false);
  } finally {
    fixture.stop();
  }
});

describe("backup import safety", () => {
  const neverConnected = () => false;

  test("refuses a path that escapes the installation", async () => {
    const zip = zipSync({ "../evil.txt": new Uint8Array([1, 2, 3]) });
    await expect(applyBackup(zip, "skip", neverConnected)).rejects.toThrow(/unsafe path/i);
  });

  test("refuses absolute paths", async () => {
    const zip = zipSync({ "/etc/passwd": new Uint8Array([1]) });
    await expect(applyBackup(zip, "skip", neverConnected)).rejects.toThrow(/unsafe path/i);
  });

  test("refuses a file outside the whitelist", async () => {
    const zip = zipSync({
      "manifest.json": new TextEncoder().encode(JSON.stringify({ version: 1 })),
      "src/index.ts": new Uint8Array([1]),
    });
    await expect(applyBackup(zip, "skip", neverConnected)).rejects.toThrow(/unsafe path/i);
  });

  test("an empty archive is accepted and reports nothing imported", async () => {
    const zip = zipSync({
      "manifest.json": new TextEncoder().encode(
        JSON.stringify({ version: 1, sessions: [], unreadable: [] }),
      ),
    });
    const report = await applyBackup(zip, "skip", neverConnected);
    expect(report.imported).toEqual([]);
    expect(report.replaced).toEqual([]);
    expect(report.files).toBe(0);
  });

  test("publishes only a fully validated archive and never replaces a live session", async () => {
    const root = mkdtempSync(join(tmpdir(), "abwa-restore-"));
    const live = join(root, "sessions/md_live");
    const restored = join(root, "sessions/md_restore");
    mkdirSync(live, { recursive: true });
    writeFileSync(join(live, "creds.json"), '{"fixture":"old"}');
    const files = {
      "sessions/md_restore/creds.json": strToU8('{"fixture":"new"}'),
      "sessions/md_live/creds.json": strToU8('{"fixture":"other"}'),
      "sessions/md_restore/metadata.json": strToU8('{"sessionName":"Restored Session"}'),
    };
    try {
      await expect(
        applyBackup(
          zipSync({ ...files, "sessions/md_restore/metadata.json": strToU8("invalid JSON") }),
          "replace",
          (id) => id === "live",
          root,
        ),
      ).rejects.toThrow(/metadata/i);
      expect(existsSync(restored)).toBe(false);
      await expect(
        applyBackup(zipSync(files), "replace", neverConnected, root, 32),
      ).rejects.toThrow(/size limit/i);
      expect(existsSync(restored)).toBe(false);
      expect(readFileSync(join(live, "creds.json"), "utf8")).toBe('{"fixture":"old"}');
      const report = await applyBackup(zipSync(files), "replace", (id) => id === "live", root);
      expect(report.imported).toEqual(["restore"]);
      expect(report.skipped).toEqual(["live"]);
      expect(readFileSync(join(live, "creds.json"), "utf8")).toBe('{"fixture":"old"}');
      expect(JSON.parse(readFileSync(join(restored, "metadata.json"), "utf8"))).toEqual({
        sessionName: "Restored Session",
      });
      const replace = await applyBackup(zipSync(files), "replace", neverConnected, root);
      expect(replace.imported).toEqual([]);
      expect(replace.replaced).toEqual(["restore", "live"]);
      expect(readFileSync(join(live, "creds.json"), "utf8")).toBe('{"fixture":"other"}');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
