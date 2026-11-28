import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { testEmailAddress } from "@deskohub/test-email";
import {
  evaluateMobileOtaChange,
  parseBunLock,
  resolveMobileProductionClosure,
} from "./mobile-ota-trigger";

const sampleLock = ({
  interpolateVersion = "2.2.4",
  interpolateIntegrity = "sha512-interpolate-a",
  nextVersion = "16.4.3",
  nextIntegrity = "sha512-next-a",
  patchedDependencies = {
    "@effect/openapi-generator@4.1.4": "patches/openapi-generator.patch",
    "@better-auth/oauth-provider@1.7.2": "patches/oauth-provider.patch",
  },
}: {
  readonly interpolateVersion?: string;
  readonly interpolateIntegrity?: string;
  readonly nextVersion?: string;
  readonly nextIntegrity?: string;
  readonly patchedDependencies?: Readonly<Record<string, string>>;
} = {}) =>
  JSON.stringify({
    lockfileVersion: 2,
    workspaces: {
      "": {
        name: "deskohub-monorepo",
        devDependencies: {
          "@effect/openapi-generator": "4.1.4",
        },
      },
      "apps/deskohub-mobile": {
        name: "deskohub-mobile",
        dependencies: {
          "@deskohub/workspace-customer-api": "workspace:*",
          "@doist/react-interpolate": "^2.2.1",
          "better-auth": "1.7.2",
        },
        devDependencies: {
          "@happy-dom/global-registrator": "^20.10.1",
        },
      },
      "apps/deskohub-workspace": {
        name: "deskohub-workspace",
        dependencies: {
          "@better-auth/oauth-provider": "1.7.2",
          next: "16.4.3",
        },
      },
      "packages/workspace-customer-api": {
        name: "@deskohub/workspace-customer-api",
        dependencies: {
          effect: "4.1.4",
        },
      },
    },
    patchedDependencies,
    packages: {
      "@deskohub/workspace-customer-api": [
        "@deskohub/workspace-customer-api@workspace:packages/workspace-customer-api",
      ],
      "@doist/react-interpolate": [
        `@doist/react-interpolate@${interpolateVersion}`,
        "",
        { peerDependencies: { react: ">=17.0.2" } },
        interpolateIntegrity,
      ],
      "better-auth": [
        "better-auth@1.7.2",
        "",
        {
          peerDependencies: { next: ">=14.0.0" },
          optionalPeers: ["next"],
        },
        "sha512-better-auth",
      ],
      effect: ["effect@4.1.4", "", {}, "sha512-effect"],
      "@happy-dom/global-registrator": [
        "@happy-dom/global-registrator@20.10.1",
        "",
        {},
        "sha512-happy-dom",
      ],
      next: [`next@${nextVersion}`, "", {}, nextIntegrity],
      "@effect/openapi-generator": [
        "@effect/openapi-generator@4.1.4",
        "",
        {},
        "sha512-openapi",
      ],
      "@better-auth/oauth-provider": [
        "@better-auth/oauth-provider@1.7.2",
        "",
        {},
        "sha512-oauth",
      ],
    },
  });

describe("evaluateMobileOtaChange", () => {
  test("skips docs, website-only, test-only, and release-script changes", () => {
    for (const changedFiles of [
      ["README.md", ".agents/skills/deskohub-mobile-release/SKILL.md"],
      ["apps/deskohub-mobile/CHANGELOG.md"],
      [
        "apps/deskohub-workspace/app/page.tsx",
        "apps/deskohub-boardgame-bar/app/page.tsx",
        "apps/dhw/src/index.ts",
      ],
      ["packages/brand-tokens/src/brand-theme.css"],
      [
        "packages/i18n/src/next.ts",
        "packages/i18n/src/action.ts",
        "packages/i18n/src/request-locale.ts",
      ],
      [
        "apps/deskohub-mobile/src/booking/family/space-cards.test.tsx",
        "apps/deskohub-mobile/src/booking/testing/fake-booking-api.ts",
        "packages/workspace-customer-api/src/workspace-customer-api.openapi.golden.json",
      ],
      [
        "apps/deskohub-mobile/scripts/release/mobile-release.ts",
        "apps/deskohub-mobile/scripts/release/mobile-ota-trigger.ts",
      ],
    ]) {
      const decision = evaluateMobileOtaChange({ changedFiles });
      expect({ changedFiles, shouldPublish: decision.shouldPublish }).toEqual({
        changedFiles,
        shouldPublish: false,
      });
    }
  });

  test("skips web-only mobile platform files", () => {
    for (const file of [
      "apps/deskohub-mobile/src/booking/payment-browser.web.ts",
      "apps/deskohub-mobile/src/auth/sign-in-screen.web.tsx",
      "apps/deskohub-mobile/src/auth/auth-client.web.ts",
      "apps/deskohub-mobile/src/auth/web-sign-in.ts",
      "apps/deskohub-mobile/src/auth/web-sign-in-failure.ts",
    ]) {
      const decision = evaluateMobileOtaChange({ changedFiles: [file] });
      expect({ file, shouldPublish: decision.shouldPublish }).toEqual({
        file,
        shouldPublish: false,
      });
    }
  });

  test("publishes on native mobile runtime source, translation, config, and workspace dependency changes", () => {
    for (const file of [
      "apps/deskohub-mobile/src/booking/payment-browser.native.ts",
      "apps/deskohub-mobile/src/booking/family/space-cards.tsx",
      "apps/deskohub-mobile/app/(tabs)/book/index.tsx",
      "apps/deskohub-mobile/messages/cs-CZ.json",
      "apps/deskohub-mobile/app.json",
      "packages/workspace-customer-api/src/customer-team-table-api.ts",
      "packages/i18n/messages/reservations/en-US.json",
      ".github/workflows/mobile-ota.yml",
    ]) {
      const decision = evaluateMobileOtaChange({ changedFiles: [file] });
      expect({ file, shouldPublish: decision.shouldPublish }).toEqual({
        file,
        shouldPublish: true,
      });
    }
  });

  test("skips lockfile-only updates for website or build-only dependencies", () => {
    const decision = evaluateMobileOtaChange({
      changedFiles: ["bun.lock"],
      beforeLockfile: sampleLock({ nextVersion: "16.4.3" }),
      afterLockfile: sampleLock({
        nextVersion: "16.4.4",
        nextIntegrity: "sha512-next-b",
      }),
    });
    expect(decision.shouldPublish).toBe(false);
  });

  test("publishes on lockfile-only updates that change a mobile production dependency", () => {
    const decision = evaluateMobileOtaChange({
      changedFiles: ["bun.lock"],
      beforeLockfile: sampleLock({ interpolateVersion: "2.2.4" }),
      afterLockfile: sampleLock({
        interpolateVersion: "2.2.5",
        interpolateIntegrity: "sha512-interpolate-b",
      }),
    });
    expect(decision.shouldPublish).toBe(true);
    expect(decision.reason).toContain("@doist/react-interpolate");
  });

  test("skips patches for non-mobile packages and publishes patches for mobile production dependencies", () => {
    const lock = sampleLock();
    const unrelatedPatch = evaluateMobileOtaChange({
      changedFiles: ["patches/openapi-generator.patch"],
      beforeLockfile: lock,
      afterLockfile: lock,
    });
    expect(unrelatedPatch.shouldPublish).toBe(false);

    const mobilePatchLock = sampleLock({
      patchedDependencies: {
        "@doist/react-interpolate@2.2.4": "patches/react-interpolate.patch",
      },
    });
    const mobilePatch = evaluateMobileOtaChange({
      changedFiles: ["patches/react-interpolate.patch"],
      beforeLockfile: mobilePatchLock,
      afterLockfile: mobilePatchLock,
    });
    expect(mobilePatch.shouldPublish).toBe(true);
    expect(mobilePatch.reason).toContain("@doist/react-interpolate@2.2.4");
  });
});

describe("repository bun.lock mobile closure", () => {
  const realLockText = readFileSync(
    resolve(import.meta.dir, "../../../../bun.lock"),
    "utf8"
  );
  const realLock = parseBunLock(realLockText);
  const closure = resolveMobileProductionClosure(realLock);

  test("includes mobile runtime dependencies like @doist/react-interpolate and excludes website-only tools", () => {
    expect(closure.has("@doist/react-interpolate")).toBe(true);
    expect(closure.has("expo")).toBe(true);
    expect(closure.has("react-native")).toBe(true);
    expect(closure.has("effect")).toBe(true);
    expect(closure.has("next")).toBe(false);
    expect(closure.has("playwright")).toBe(false);
    expect(closure.has("@effect/openapi-generator")).toBe(false);
  });

  test("skips known non-mobile patches in bun.lock and publishes when a mobile dependency in bun.lock is patched", () => {
    const nonMobilePatchPrefixes = [
      "@effect/openapi-generator@",
      "@better-auth/oauth-provider@",
      "@better-auth/cimd@",
    ];
    const nonMobilePatches = Object.entries(
      realLock.patchedDependencies
    ).filter(([spec]) =>
      nonMobilePatchPrefixes.some((prefix) => spec.startsWith(prefix))
    );

    for (const [, patchPath] of nonMobilePatches) {
      const decision = evaluateMobileOtaChange({
        changedFiles: [patchPath],
        beforeLockfile: realLockText,
        afterLockfile: realLockText,
      });
      expect({ patchPath, shouldPublish: decision.shouldPublish }).toEqual({
        patchPath,
        shouldPublish: false,
      });
    }

    const nextSpec = realLock.packages.next?.specifier;
    expect(nextSpec).toBeDefined();
    if (nextSpec === undefined) return;
    const unrelatedPatchPath = "patches/next-server-only.patch";
    const unrelatedPatchDecision = evaluateMobileOtaChange({
      changedFiles: [unrelatedPatchPath],
      beforeLockfile: realLockText,
      afterLockfile: realLockText,
      beforePatchedDependencies: { [nextSpec]: unrelatedPatchPath },
      afterPatchedDependencies: { [nextSpec]: unrelatedPatchPath },
    });
    expect(unrelatedPatchDecision.shouldPublish).toBe(false);

    const interpolateSpec = closure.get("@doist/react-interpolate")?.specifier;
    expect(interpolateSpec).toBeDefined();
    if (interpolateSpec === undefined) return;
    const mobilePatchPath = "patches/react-interpolate.patch";
    const mobilePatchDecision = evaluateMobileOtaChange({
      changedFiles: [mobilePatchPath],
      beforeLockfile: realLockText,
      afterLockfile: realLockText,
      beforePatchedDependencies: { [interpolateSpec]: mobilePatchPath },
      afterPatchedDependencies: { [interpolateSpec]: mobilePatchPath },
    });
    expect(mobilePatchDecision.shouldPublish).toBe(true);
    expect(mobilePatchDecision.reason).toContain(interpolateSpec);
  });
});

describe("mobile-ota-trigger CLI staleness, renames, and surviving-job verification", () => {
  const triggerScript = resolve(import.meta.dir, "mobile-ota-trigger.ts");

  const runIn = (cwd: string, cmd: readonly string[]) => {
    const proc = Bun.spawnSync([...cmd], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = new TextDecoder().decode(proc.stdout);
    const stderr = new TextDecoder().decode(proc.stderr);
    if (proc.exitCode !== 0) {
      throw new Error(`${cmd.join(" ")} failed (${proc.exitCode}): ${stderr}`);
    }
    return stdout.trim();
  };

  const commitFile = (
    repo: string,
    relativePath: string,
    content: string,
    message: string
  ) => {
    const fullPath = join(repo, relativePath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf8");
    runIn(repo, ["git", "add", relativePath]);
    runIn(repo, ["git", "commit", "-m", message]);
    return runIn(repo, ["git", "rev-parse", "HEAD"]);
  };

  const runTrigger = (repo: string, args: readonly string[]) => {
    const out = runIn(repo, [process.execPath, triggerScript, ...args]);
    const map = Object.fromEntries(
      out
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => {
          const idx = line.indexOf("=");
          return [line.slice(0, idx), line.slice(idx + 1)];
        })
    );
    return {
      shouldPublish: map["should-publish"] === "true",
      reason: map.reason ?? "",
    };
  };

  test("handles stale reruns, reversed queue survival, lockfile diffs, and native-to-web file renames", () => {
    const repo = mkdtempSync(join(tmpdir(), "mobile-ota-trigger-"));
    try {
      runIn(repo, ["git", "init", "-b", "main"]);
      runIn(repo, [
        "git",
        "config",
        "user.email",
        testEmailAddress("mobile-ota-trigger"),
      ]);
      runIn(repo, ["git", "config", "user.name", "Test"]);

      const base = commitFile(repo, "bun.lock", sampleLock(), "base");
      const mobileCommit = commitFile(
        repo,
        "apps/deskohub-mobile/src/booking/widget.native.tsx",
        "export const widget = 'native';\n",
        "feat(mobile): add native widget override"
      );

      // Current on main: allowed.
      expect(
        runTrigger(repo, [
          "check-current",
          "--head",
          mobileCommit,
          "--main",
          "main",
        ]).shouldPublish
      ).toBe(true);

      // Docs-only commit lands after mobileCommit: mobileCommit is still current.
      commitFile(repo, "README.md", "# Docs\n", "docs: update readme");
      expect(
        runTrigger(repo, [
          "check-current",
          "--head",
          mobileCommit,
          "--main",
          "main",
        ]).shouldPublish
      ).toBe(true);

      // Unrelated lockfile update lands: decide skips it, and mobileCommit is still current.
      const unrelatedLockCommit = commitFile(
        repo,
        "bun.lock",
        sampleLock({ nextVersion: "16.4.4", nextIntegrity: "sha512-next-b" }),
        "chore: bump next"
      );
      expect(
        runTrigger(repo, [
          "decide",
          "--event",
          "push",
          "--before",
          mobileCommit,
          "--head",
          unrelatedLockCommit,
          "--main",
          "main",
        ]).shouldPublish
      ).toBe(false);
      expect(
        runTrigger(repo, [
          "check-current",
          "--head",
          mobileCommit,
          "--main",
          "main",
        ]).shouldPublish
      ).toBe(true);

      // Moving a native override to a web-only filename changes the native bundle
      // (native falls back to widget.tsx), so decide must still publish.
      runIn(repo, [
        "git",
        "mv",
        "apps/deskohub-mobile/src/booking/widget.native.tsx",
        "apps/deskohub-mobile/src/booking/widget.web.tsx",
      ]);
      runIn(repo, ["git", "commit", "-m", "refactor(mobile): move widget"]);
      const renameCommit = runIn(repo, ["git", "rev-parse", "HEAD"]);
      const renameDecision = runTrigger(repo, [
        "decide",
        "--event",
        "push",
        "--before",
        unrelatedLockCommit,
        "--head",
        renameCommit,
        "--main",
        "main",
      ]);
      expect(renameDecision.shouldPublish).toBe(true);
      expect(renameDecision.reason).toContain("widget.native.tsx");

      // Mobile lockfile update lands: decide publishes it, and older mobileCommit is now superseded.
      const mobileLockCommit = commitFile(
        repo,
        "bun.lock",
        sampleLock({
          nextVersion: "16.4.4",
          nextIntegrity: "sha512-next-b",
          interpolateVersion: "2.2.5",
          interpolateIntegrity: "sha512-interpolate-b",
        }),
        "chore: bump @doist/react-interpolate"
      );
      expect(
        runTrigger(repo, [
          "decide",
          "--event",
          "push",
          "--before",
          renameCommit,
          "--head",
          mobileLockCommit,
          "--main",
          "main",
        ]).shouldPublish
      ).toBe(true);

      // A stale rerun of decide on mobileCommit against live main is rejected.
      const staleDecide = runTrigger(repo, [
        "decide",
        "--event",
        "push",
        "--before",
        base,
        "--head",
        mobileCommit,
        "--main",
        "main",
      ]);
      expect(staleDecide.shouldPublish).toBe(false);
      expect(staleDecide.reason).toContain("superseded");

      // Reversed queue order: when an earlier eligible job (renameCommit)
      // survives in `publish` and checks out live `main` (mobileLockCommit),
      // `verify-on-main` approves publishing live `main` so mobileLockCommit is
      // never dropped or reverted.
      const survivingPublish = runTrigger(repo, [
        "verify-on-main",
        "--event-head",
        renameCommit,
        "--main",
        "main",
      ]);
      expect(survivingPublish.shouldPublish).toBe(true);
      expect(survivingPublish.reason).toContain(mobileLockCommit.slice(0, 12));

      // Commit off main is refused by both decide and verify-on-main.
      runIn(repo, ["git", "checkout", "-b", "side-branch", base]);
      const sideCommit = commitFile(
        repo,
        "apps/deskohub-mobile/src/booking/screen.tsx",
        "export const screen = 2;\n",
        "side branch change"
      );
      expect(
        runTrigger(repo, [
          "decide",
          "--event",
          "push",
          "--before",
          base,
          "--head",
          sideCommit,
          "--main",
          "main",
        ]).shouldPublish
      ).toBe(false);
      expect(
        runTrigger(repo, [
          "verify-on-main",
          "--event-head",
          sideCommit,
          "--main",
          "main",
        ]).shouldPublish
      ).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
