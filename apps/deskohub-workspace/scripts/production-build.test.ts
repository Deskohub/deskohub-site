import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findDeploymentUrl,
  readReleaseFeatureFlagSnapshot,
  skippedSourceMapUploadWarnings,
} from "./production-build";
import { releaseFeatureFlagSnapshotMarker } from "./release-feature-flag-snapshot";
import { runCommand } from "./shared/command";

describe("findDeploymentUrl", () => {
  test("returns the final Vercel deployment URL", () => {
    expect(
      findDeploymentUrl(`
Inspect: https://vercel.com/example/deployment
Production: https://workspace-old.vercel.app
Aliased: https://workspace-new.vercel.app
`)
    ).toBe("https://workspace-new.vercel.app");
  });
});

describe("skippedSourceMapUploadWarnings", () => {
  test("annotates the release run once per skipped upload", () => {
    expect(
      skippedSourceMapUploadWarnings(`
18:48:43.956 deskohub-workspace:build:source-maps: $ bun scripts/upload-source-maps.ts
18:48:50.101 deskohub-workspace:build:source-maps: PostHog source-map upload attempt failed (transient): posthog-cli exited with code 1: HTTP 503.
18:49:20.512 deskohub-workspace:build:source-maps: PostHog source-map upload skipped: posthog-cli exited with code 1: HTTP 503. Deleted 2 public source maps; 100% unsymbolicated\r
`)
    ).toEqual([
      "::warning title=Source maps not uploaded to PostHog::posthog-cli exited with code 1: HTTP 503. Deleted 2 public source maps; 100%25 unsymbolicated\n",
    ]);
  });

  test("stays quiet when the upload succeeded", () => {
    expect(
      skippedSourceMapUploadWarnings(
        "deskohub-workspace:build:source-maps: $ bun scripts/upload-source-maps.ts\n"
      )
    ).toEqual([]);
  });
});

describe("the feature flags handed to the backend release", () => {
  const deploymentUrl = "https://workspace-staged.vercel.app";
  const snapshot = '{"generatedAt":"2026-12-24T08:00:00.000Z"}';
  const storedLine = `deskohub-workspace:feature-flags:snapshot: ${releaseFeatureFlagSnapshotMarker} ${snapshot}`;

  /** Runs the release's build script against a stand-in for the Vercel CLI. */
  const build = async (inspect: string) => {
    const directory = mkdtempSync(join(tmpdir(), "production-build-"));
    try {
      const output = join(directory, "output");
      writeFileSync(output, "");
      // The live stream never carries the line; only the named deployment's
      // stored log may answer.
      writeFileSync(
        join(directory, "bunx"),
        `#!/bin/sh
case "$2 $3" in
  "deploy "*) echo "Building"; echo "${deploymentUrl}" ;;
  "inspect ${deploymentUrl}") ${inspect} ;;
  *) exit 64 ;;
esac
`,
        { mode: 0o755 }
      );
      const result = await runCommand(
        [process.execPath, join(import.meta.dir, "production-build.ts")],
        {
          env: {
            ...process.env,
            GITHUB_OUTPUT: output,
            PATH: `${directory}:${process.env.PATH}`,
            VERCEL_TOKEN: "synthetic-token",
          },
          timeoutMs: 20_000,
        }
      );
      return { result, outputs: readFileSync(output, "utf8") };
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  };

  test("come from the stored log when the live stream lost the line", async () => {
    const { outputs, result } = await build(`echo '${storedLine}' >&2`);

    expect(result.exitCode).toBe(0);
    expect(outputs).toBe(
      `url=${deploymentUrl}\nfeature-flag-snapshot=${snapshot}\n`
    );
  });

  test("are left out, and the release goes on, when the log can't be read", async () => {
    const { outputs, result } = await build(`echo '${storedLine}' >&2; exit 1`);

    expect(result.exitCode).toBe(0);
    expect(outputs).toBe(`url=${deploymentUrl}\nfeature-flag-snapshot=\n`);
    expect(`${result.stdout}${result.stderr}`).not.toContain("synthetic-token");
  });

  for (const [name, run] of [
    ["hangs", (_command, options) => runCommand(["sleep", "20"], options)],
    ["can't start", () => Promise.reject(new Error("no such command"))],
  ] satisfies [string, typeof runCommand][]) {
    test(`are left out when the log command ${name}`, async () => {
      expect(
        await readReleaseFeatureFlagSnapshot({
          deploymentUrl,
          run,
          timeoutMs: 100,
          vercelToken: "synthetic-token",
        })
      ).toBeUndefined();
    });
  }
});
