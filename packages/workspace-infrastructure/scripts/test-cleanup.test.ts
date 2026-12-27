import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import settings from "../bunfig.toml";

const created = 2000;

// Both files are the same, so the order Bun picks doesn't matter.
const fixture = `
  import { heapStats } from "bun:jsc";
  import { expect, test } from "bun:test";

  const signals = () => heapStats().objectTypeCounts.AbortSignal ?? 0;
  const inherited = signals();

  test("make requests", () => {
    for (let index = 0; index < ${created}; index += 1)
      AbortSignal.timeout(15_000);
    expect(signals()).toBeGreaterThanOrEqual(${created});
    console.log("inherited=" + inherited);
  });
`;

test("a finished test file leaves no abort signals for the next one to clean up", async () => {
  const directory = mkdtempSync(join(tmpdir(), "infrastructure-test-cleanup-"));
  try {
    for (const name of ["one", "two"])
      writeFileSync(join(directory, `${name}.test.ts`), fixture);
    const run = Bun.spawn(
      [
        process.execPath,
        "test",
        "--isolate",
        ...settings.test.preload.map(
          (file: string) => `--preload=${join(import.meta.dir, "..", file)}`
        ),
      ],
      { cwd: directory, stdout: "pipe", stderr: "pipe" }
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
      run.exited,
    ]);
    expect(exitCode, stderr).toBe(0);
    const inherited = Array.from(
      stdout.matchAll(/^inherited=(\d+)$/gm),
      ([, count]) => Number(count)
    );
    expect(inherited).toHaveLength(2);
    expect(Math.max(...inherited)).toBeLessThan(created / 10);
  } finally {
    rmSync(directory, { recursive: true });
  }
}, 30_000);
