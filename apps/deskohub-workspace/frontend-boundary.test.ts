import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import allowlist from "./frontend-boundary.allowlist.json" with {
  type: "json",
};

/**
 * Backend code moves out of the Next app into the Workspace API. These
 * modules belong to the backend; app files may still import them at runtime
 * only while listed in the allowlist, which only shrinks.
 */
const backendModules = [
  "@deskohub/workspace-backend",
  "drizzle-orm",
  "pg",
  "@effect/sql-pg",
  "@deskohub/cloudinary/server",
  "@deskohub/dotypos",
  "@deskohub/email-resend",
  "@deskohub/google-calendar",
  "@deskohub/igloohome",
  "@deskohub/nexi",
];

const isBackendModule = (specifier: string) =>
  backendModules.some(
    (module) => specifier === module || specifier.startsWith(`${module}/`)
  );

const staticImport =
  /(?:^|[\n;])\s*(?:import|export)(?!\s+type\b)(?:[^"';]*?\sfrom)?\s*["']([^"']+)["']/g;
const dynamicImport = /\bimport\(\s*["']([^"']+)["']\s*\)/g;

const importsBackendAtRuntime = (source: string) =>
  [...source.matchAll(staticImport), ...source.matchAll(dynamicImport)].some(
    ([, specifier]) => specifier !== undefined && isBackendModule(specifier)
  );

const appRoot = import.meta.dir;
const ignoredDirectories = ["node_modules/", ".next/", "e2e/", "scripts/"];

const scanApp = async () => {
  const importers: string[] = [];
  for await (const path of new Bun.Glob("**/*.{ts,tsx,mts}").scan(appRoot)) {
    if (ignoredDirectories.some((directory) => path.startsWith(directory)))
      continue;
    if (/\.(test|type-test|browser-acceptance\.test)\.tsx?$/.test(path))
      continue;
    if (importsBackendAtRuntime(await readFile(join(appRoot, path), "utf8")))
      importers.push(path);
  }
  return importers.sort();
};

test("recognises runtime backend imports and skips type-only ones", () => {
  expect(importsBackendAtRuntime('import { db } from "pg";')).toBe(true);
  expect(
    importsBackendAtRuntime(
      'import {\n  a,\n} from "@deskohub/workspace-backend/x";'
    )
  ).toBe(true);
  expect(importsBackendAtRuntime('export * from "drizzle-orm";')).toBe(true);
  expect(importsBackendAtRuntime('await import("@deskohub/nexi");')).toBe(true);
  expect(importsBackendAtRuntime('import type { A } from "pg";')).toBe(false);
  expect(importsBackendAtRuntime('import { a } from "pg-format";')).toBe(false);
  expect(
    importsBackendAtRuntime('import { a } from "@deskohub/cloudinary/webhook";')
  ).toBe(false);
});

test("no app file outside the allowlist imports backend code at runtime", async () => {
  const importers = await scanApp();
  const allowed = new Set(allowlist);
  expect(importers.filter((path) => !allowed.has(path))).toEqual([]);
  // Remove a file from the allowlist once it stops importing backend code.
  expect(allowlist.filter((path) => !importers.includes(path))).toEqual([]);
  expect(allowlist).toEqual([...allowlist].sort());
});
