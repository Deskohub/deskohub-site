import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const vercelOnlyModules = [
  "next/cache",
  "@/shared/backend/shared-snapshot",
  "@/shared/rpc/workspace-backend-preview.server",
  "@/features/reservation/backend/availability-inventory-cache.server",
];

const backendServiceDirectories = [
  path.join(import.meta.dir),
  path.join(import.meta.dir, "../../backend"),
];

const sourceFiles = async (directory: string) =>
  (await readdir(directory)).filter(
    (name) => name.endsWith(".ts") && !name.includes(".test")
  );

describe("email campaign backend services", () => {
  test("take advisory availability from their edge instead of the Vercel snapshot adapter", async () => {
    const offenders: string[] = [];
    for (const directory of backendServiceDirectories) {
      for (const name of await sourceFiles(directory)) {
        const source = await readFile(path.join(directory, name), "utf8");
        for (const specifier of vercelOnlyModules) {
          if (source.includes(`"${specifier}"`)) {
            offenders.push(`${name} -> ${specifier}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
