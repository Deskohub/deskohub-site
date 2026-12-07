import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { unzipSync } from "fflate";
import {
  buildZipArchive,
  isSafeZipEntryPath,
  ZipArchiveAssemblyError,
  zipArchiveMaxEntries,
} from "./zip-archive";

describe("buildZipArchive", () => {
  test("assembles UTF-8 entries that decode back to the exact content", () => {
    const identityContent = JSON.stringify({ email: testEmailAddress("ada") });
    const bytes = buildZipArchive([
      { path: "manifest.json", content: '{"schemaVersion":2}' },
      { path: "identity.json", content: identityContent },
      { path: "početna.json", content: '{"note":"český text ✓"}' },
    ]);
    const unzipped = unzipSync(bytes);
    expect(Object.keys(unzipped).sort()).toEqual([
      "identity.json",
      "manifest.json",
      "početna.json",
    ]);
    expect(new TextDecoder().decode(unzipped["identity.json"])).toBe(
      identityContent
    );
    expect(new TextDecoder().decode(unzipped["početna.json"])).toBe(
      '{"note":"český text ✓"}'
    );
  });

  test("stores binary entries byte for byte beside text entries", () => {
    const pdf = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0xff]);
    const bytes = buildZipArchive([
      { path: "manifest.json", content: "{}" },
      { path: "invoices/WS-2099-000001.pdf", content: pdf },
    ]);
    const unzipped = unzipSync(bytes);
    expect(Object.keys(unzipped).sort()).toEqual([
      "invoices/WS-2099-000001.pdf",
      "manifest.json",
    ]);
    expect(unzipped["invoices/WS-2099-000001.pdf"]).toEqual(pdf);
  });

  test("fits the largest account data export the policy allows", () => {
    const pdf = new Uint8Array(32 * 1024);
    const entries = [
      { path: "manifest.json", content: "{}" },
      ...Array.from({ length: 12 }, (_, index) => ({
        path: `section-${index}.json`,
        content: "{}",
      })),
      ...Array.from({ length: 1000 }, (_, index) => ({
        path: `documents/${index}.pdf`,
        content: pdf,
      })),
    ];
    expect(entries.length).toBeLessThanOrEqual(zipArchiveMaxEntries);
    expect(() => buildZipArchive(entries)).not.toThrow();
  });

  test("rejects unsafe, duplicate, oversized, and over-count archives without producing output", () => {
    expect(() =>
      buildZipArchive([{ path: "/absolute.json", content: "{}" }])
    ).toThrow(ZipArchiveAssemblyError);
    expect(() =>
      buildZipArchive([{ path: "a/../escape.json", content: "{}" }])
    ).toThrow(ZipArchiveAssemblyError);
    expect(() =>
      buildZipArchive([
        { path: "same.json", content: "{}" },
        { path: "same.json", content: "{}" },
      ])
    ).toThrow(ZipArchiveAssemblyError);
    expect(() =>
      buildZipArchive([
        { path: "big.pdf", content: new Uint8Array(16 * 1024 * 1024 + 1) },
      ])
    ).toThrow(ZipArchiveAssemblyError);
    expect(() =>
      buildZipArchive(
        Array.from({ length: zipArchiveMaxEntries + 1 }, (_, index) => ({
          path: `entry-${index}.json`,
          content: "{}",
        }))
      )
    ).toThrow(ZipArchiveAssemblyError);
    // Entries individually under the per-entry cap but jointly over the
    // total cap must also fail closed.
    expect(() =>
      buildZipArchive(
        Array.from({ length: 5 }, (_, index) => ({
          path: `entry-${index}.pdf`,
          content: new Uint8Array(15 * 1024 * 1024),
        }))
      )
    ).toThrow(ZipArchiveAssemblyError);
  });

  test("respects custom tighter limits", () => {
    expect(() =>
      buildZipArchive([{ path: "a.json", content: "{}" }], { maxEntries: 0 })
    ).toThrow(ZipArchiveAssemblyError);
    const bytes = buildZipArchive([{ path: "a.json", content: "{}" }], {
      maxTotalBytes: 2,
    });
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(() =>
      buildZipArchive([{ path: "a.pdf", content: new Uint8Array(3) }], {
        maxEntryBytes: 2,
      })
    ).toThrow(ZipArchiveAssemblyError);
  });
});

describe("isSafeZipEntryPath", () => {
  test("accepts ordinary nested names and rejects traversal and control characters", () => {
    expect(isSafeZipEntryPath("sections/identity.json")).toBe(true);
    expect(isSafeZipEntryPath("manifest.json")).toBe(true);
    expect(isSafeZipEntryPath("")).toBe(false);
    expect(isSafeZipEntryPath("/leadingslash.json")).toBe(false);
    expect(isSafeZipEntryPath("back\\slash.json")).toBe(false);
    expect(isSafeZipEntryPath("a/../b.json")).toBe(false);
    expect(isSafeZipEntryPath("new\nline.json")).toBe(false);
  });
});
