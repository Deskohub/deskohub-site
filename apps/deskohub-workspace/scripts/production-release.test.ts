import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vercelConfig from "@/vercel.json";
import {
  assertAuthSessionReady,
  assertCanonicalLandingReady,
  assertEmailPreferencesRpcReady,
  assertLiveProjectCrons,
  assertStagedDeploymentCrons,
  emitRollbackTarget,
  promoteStagedDeployment,
  requiredProductionAliases,
  resolveCanonicalAlias,
  resolveProductionRollbackTarget,
  verifyCanonicalAliasServes,
  verifyCutoverInputs,
} from "./production-release";
import { runCommand } from "./shared/command";

type VercelApiPayload =
  | {
      readonly id?: string;
      readonly projectId?: string;
      readonly target?: string;
      readonly readyState?: string;
      readonly url?: string;
      readonly crons?: readonly {
        readonly path?: string;
        readonly schedule?: string;
      }[];
    }
  | {
      readonly id?: string;
      readonly crons?: {
        readonly deploymentId?: string | null;
        readonly definitions?: readonly {
          readonly path?: string;
          readonly schedule?: string;
        }[];
      } | null;
    }
  | {
      readonly deployment?: {
        readonly id: string | null;
        readonly url: string | null;
      };
    }
  | {
      readonly aliases?: readonly {
        readonly alias: string;
        readonly deploymentId?: string | null;
        readonly deployment?: {
          readonly id?: string | null;
          readonly url?: string | null;
        };
      }[];
      readonly pagination?: {
        readonly count: number;
        readonly next: number | null;
      };
    };

const jsonResponse = (payload: VercelApiPayload, status = 200) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });

const nullSessionResponse = () =>
  new Response("null", {
    status: 200,
    headers: { "cache-control": "private, no-store" },
  });

const stagedDeploymentUrl =
  "https://deskohub-workspace-site-a1b2c3d4e-deskohub-bar.vercel.app";

let originalFetch: typeof globalThis.fetch | undefined;
const mockGlobalFetch = (implementation: typeof globalThis.fetch) => {
  originalFetch ??= globalThis.fetch;
  globalThis.fetch = mock(implementation);
};

afterEach(() => {
  if (originalFetch) {
    globalThis.fetch = originalFetch;
    originalFetch = undefined;
  }
});

describe("workspace production release checks", () => {
  test("passes the protection bypass only to a validated staged probe", async () => {
    const bypassSecret = "test-protection-bypass";
    const requests: Array<{ readonly init?: RequestInit; readonly url: URL }> =
      [];

    await assertAuthSessionReady(
      stagedDeploymentUrl,
      async (input, init) => {
        requests.push({ init, url: new URL(input.toString()) });
        return nullSessionResponse();
      },
      { deploymentProtectionBypassSecret: bypassSecret }
    );

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url.toString()).toBe(
      `${stagedDeploymentUrl}/api/auth/get-session`
    );
    expect(requests[0]?.init?.headers).toEqual({
      "x-vercel-protection-bypass": bypassSecret,
    });
    expect(requests[0]?.init?.redirect).toBe("error");
  });

  test("requires a backend RPC rejection from the staged deployment", async () => {
    await assertEmailPreferencesRpcReady(
      stagedDeploymentUrl,
      "synthetic-bypass",
      async (input, init) => {
        const request = new URL(input.toString());
        expect(request.origin).toBe(stagedDeploymentUrl);
        expect(request.pathname).toBe("/api/email-campaigns/unsubscribe");
        expect(request.searchParams.get("token")).toMatch(/^[\w-]+\.A{43}$/);
        expect(init?.redirect).toBe("error");
        expect(init?.headers).toEqual({
          "x-vercel-protection-bypass": "synthetic-bypass",
        });
        return Response.json(
          { code: "email_preferences_rpc_rejected" },
          { status: 400 }
        );
      }
    );
    for (const response of [
      Response.json({ error: "invalid link" }, { status: 400 }),
      new Response(null, { status: 503 }),
    ]) {
      await expect(
        assertEmailPreferencesRpcReady(
          stagedDeploymentUrl,
          "synthetic-bypass",
          async () => response
        )
      ).rejects.toThrow("did not return a typed rejection");
    }
  });

  test("keeps canonical probes free of a configured protection bypass", async () => {
    const bypassSecret = "test-canonical-protection-bypass";
    const previousBypassSecret = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
    const requests: RequestInit[] = [];
    process.env.VERCEL_AUTOMATION_BYPASS_SECRET = bypassSecret;

    try {
      await assertCanonicalLandingReady(async (input, init) => {
        requests.push(init ?? {});
        const url = new URL(input.toString());
        if (url.pathname === "/api/auth/get-session") {
          return nullSessionResponse();
        }
        return new Response('<h1 id="landing-page-heading">Workspace</h1>', {
          status: 200,
        });
      });
    } finally {
      if (previousBypassSecret === undefined) {
        delete process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
      } else {
        process.env.VERCEL_AUTOMATION_BYPASS_SECRET = previousBypassSecret;
      }
    }

    expect(requests).toHaveLength(2);
    for (const init of requests) {
      const headers = new Headers(init.headers);
      expect(headers.get("x-vercel-protection-bypass")).toBeNull();
      expect(headers.get("cookie")).toBeNull();
    }
  });

  test("rejects unsupported protected staged targets before making a request", async () => {
    const fetchImpl = mock(async () => nullSessionResponse());
    const targets = [
      "http://deskohub-workspace-site-a1b2c3d4e-deskohub-bar.vercel.app",
      "https://workspace.example.com",
      "https://deskohub-workspace-git-main-deskohub-bar.vercel.app",
      `${stagedDeploymentUrl}/path`,
      `${stagedDeploymentUrl}?redirect=https%3A%2F%2Fevil.example.com`,
    ];

    for (const target of targets) {
      await expect(
        assertAuthSessionReady(target, fetchImpl, {
          deploymentProtectionBypassSecret: "test-protection-bypass",
        })
      ).rejects.toThrow();
    }

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("rejects a staged redirect response without following its target or exposing the secret", async () => {
    const bypassSecret = "test-redirect-protection-bypass";
    const redirectTarget = "https://evil.example.com/collect";
    const requests: Array<{ readonly init?: RequestInit; readonly url: URL }> =
      [];

    const failure = await assertAuthSessionReady(
      stagedDeploymentUrl,
      async (input, init) => {
        requests.push({ init, url: new URL(input.toString()) });
        return new Response(null, {
          status: 302,
          headers: { location: redirectTarget },
        });
      },
      { deploymentProtectionBypassSecret: bypassSecret }
    ).catch((error) => error);

    expect(failure).toBeInstanceOf(Error);
    assert(failure instanceof Error);
    expect(failure.message).toContain("failed with 302");
    expect(failure.message).not.toContain(bypassSecret);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.init?.redirect).toBe("error");
    expect(requests[0]?.url.toString()).not.toBe(redirectTarget);
  });

  test("rejects a session response without private/no-store", async () => {
    await expect(
      assertAuthSessionReady(
        "https://staged.vercel.app",
        async () =>
          new Response("null", {
            status: 200,
            headers: { "cache-control": "no-store" },
          })
      )
    ).rejects.toThrow("private, no-store");
  });

  test("rejects an authenticated-looking session response", async () => {
    await expect(
      assertAuthSessionReady(
        "https://staged.vercel.app",
        async () =>
          new Response('{"user":{"id":"x"}}', {
            status: 200,
            headers: { "cache-control": "private, no-store" },
          })
      )
    ).rejects.toThrow("null session");
  });

  test("probes the customer-facing production host for the session endpoint and landing page", async () => {
    const requests: Array<{ readonly init?: RequestInit; readonly url: URL }> =
      [];
    await assertCanonicalLandingReady(async (input, init) => {
      const url = new URL(input.toString());
      requests.push({ init, url });
      if (url.pathname === "/api/auth/get-session") {
        return nullSessionResponse();
      }
      return new Response('<h1 id="landing-page-heading">Workspace</h1>', {
        status: 200,
      });
    });

    expect(requests.map(({ url }) => url.host)).toEqual([
      "workspace.deskohub.cz",
      "workspace.deskohub.cz",
    ]);
    expect(requests.map(({ url }) => url.pathname)).toEqual([
      "/api/auth/get-session",
      "/en-US",
    ]);
    expect(requests[1]?.init?.redirect).toBe("error");
  });

  test("rejects a landing page with the wrong heading marker", async () => {
    await expect(
      assertCanonicalLandingReady(async (input) => {
        const url = new URL(input.toString());
        if (url.pathname === "/api/auth/get-session") {
          return nullSessionResponse();
        }
        return new Response('<h1 id="some-other-heading">Workspace</h1>', {
          status: 200,
        });
      })
    ).rejects.toThrow("landing-page heading");
  });

  test("rejects landing redirects without following them", async () => {
    const requests: Array<{ readonly init?: RequestInit; readonly url: URL }> =
      [];

    await expect(
      assertCanonicalLandingReady(async (input, init) => {
        const url = new URL(input.toString());
        requests.push({ init, url });
        if (url.pathname === "/api/auth/get-session") {
          return nullSessionResponse();
        }
        return new Response(null, {
          status: 302,
          headers: { location: "https://other.example/" },
        });
      })
    ).rejects.toThrow("failed with 302");

    expect(requests[1]?.url.pathname).toBe("/en-US");
    expect(requests[1]?.init?.redirect).toBe("error");
  });

  test("rejects an unhealthy canonical anonymous session before probing the landing page", async () => {
    const requests: URL[] = [];

    await expect(
      assertCanonicalLandingReady(async (input) => {
        const url = new URL(input.toString());
        requests.push(url);
        if (url.pathname === "/api/auth/get-session") {
          return new Response("unavailable", { status: 503 });
        }
        return new Response('<h1 id="landing-page-heading">Workspace</h1>', {
          status: 200,
        });
      })
    ).rejects.toThrow("failed with 503");

    expect(requests.map((url) => url.pathname)).toEqual([
      "/api/auth/get-session",
    ]);
  });

  test("scopes the canonical alias lookup to the configured Vercel project and team", async () => {
    const requested: URL[] = [];
    mockGlobalFetch((input) => {
      requested.push(new URL(input.toString()));
      return jsonResponse({
        projectId: "prj_test",
        deployment: {
          id: "dpl_retained",
          url: "https://workspace-retained.vercel.app",
        },
      });
    });

    const alias = await resolveCanonicalAlias("token", "prj_test", "team_test");

    expect(alias.projectId).toBe("prj_test");
    expect(requested).toHaveLength(1);
    expect(requested[0]?.pathname).toBe(
      "/v4/aliases/deskohub-workspace-site.vercel.app"
    );
    expect(requested[0]?.searchParams.get("teamId")).toBe("team_test");
    expect(requested[0]?.searchParams.get("projectId")).toBe("prj_test");
  });

  test("fails closed when the canonical alias belongs to a different Vercel project", async () => {
    mockGlobalFetch(() =>
      jsonResponse({
        projectId: "prj_other",
        deployment: {
          id: "dpl_other",
          url: "https://workspace-other-project.vercel.app",
        },
      })
    );

    await expect(
      resolveCanonicalAlias("token", "prj_test", "team_test")
    ).rejects.toThrow("different Vercel project");
  });

  test("fails closed when the alias response omits its owning project", async () => {
    mockGlobalFetch(() =>
      jsonResponse({
        deployment: {
          id: "dpl_unknown",
          url: "https://workspace-unknown.vercel.app",
        },
      })
    );

    await expect(
      resolveCanonicalAlias("token", "prj_test", undefined)
    ).rejects.toThrow("different Vercel project");
  });

  test("fails closed when the canonical production alias serves no deployment url", async () => {
    mockGlobalFetch(() =>
      jsonResponse({
        projectId: "prj_test",
        deployment: { id: "dpl_retained", url: null },
      })
    );

    await expect(
      resolveProductionRollbackTarget("token", "prj_test", undefined)
    ).rejects.toThrow("canonical production alias");
  });

  test("publishes the masked rollback target only through the GitHub output file", async () => {
    const outputFile = join(
      mkdtempSync(join(tmpdir(), "rollback-target-")),
      "github-output"
    );
    await appendFile(outputFile, "earlier_step_output=1\n");
    const stdout: string[] = [];
    const stdoutWrite = spyOn(process.stdout, "write").mockImplementation(
      (chunk) => {
        stdout.push(
          chunk instanceof Uint8Array ? new TextDecoder().decode(chunk) : chunk
        );
        return true;
      }
    );
    const previousEnv = {
      VERCEL_TOKEN: process.env.VERCEL_TOKEN,
      VERCEL_PROJECT_ID: process.env.VERCEL_PROJECT_ID,
      VERCEL_ORG_ID: process.env.VERCEL_ORG_ID,
      GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
    };
    process.env.VERCEL_TOKEN = "test-token";
    process.env.VERCEL_PROJECT_ID = "prj_test";
    delete process.env.VERCEL_ORG_ID;
    process.env.GITHUB_OUTPUT = outputFile;
    mockGlobalFetch(() =>
      jsonResponse({
        projectId: "prj_test",
        deployment: {
          id: "dpl_retained",
          url: "https://workspace-older.vercel.app",
        },
      })
    );

    try {
      await emitRollbackTarget();
    } finally {
      stdoutWrite.mockRestore();
      if (previousEnv.VERCEL_TOKEN === undefined) {
        delete process.env.VERCEL_TOKEN;
      } else {
        process.env.VERCEL_TOKEN = previousEnv.VERCEL_TOKEN;
      }
      if (previousEnv.VERCEL_PROJECT_ID === undefined) {
        delete process.env.VERCEL_PROJECT_ID;
      } else {
        process.env.VERCEL_PROJECT_ID = previousEnv.VERCEL_PROJECT_ID;
      }
      if (previousEnv.VERCEL_ORG_ID === undefined) {
        delete process.env.VERCEL_ORG_ID;
      } else {
        process.env.VERCEL_ORG_ID = previousEnv.VERCEL_ORG_ID;
      }
      if (previousEnv.GITHUB_OUTPUT === undefined) {
        delete process.env.GITHUB_OUTPUT;
      } else {
        process.env.GITHUB_OUTPUT = previousEnv.GITHUB_OUTPUT;
      }
    }

    expect(stdout.join("")).toBe(
      "::add-mask::https://workspace-older.vercel.app\n::add-mask::dpl_retained\n"
    );
    expect(await Bun.file(outputFile).text()).toBe(
      "earlier_step_output=1\nprevious_url=https://workspace-older.vercel.app\nbaseline_id=dpl_retained\n"
    );
  });

  test("fails closed without publishing an output when the rollback target cannot be resolved", async () => {
    const outputFile = join(
      mkdtempSync(join(tmpdir(), "rollback-target-")),
      "github-output"
    );
    await appendFile(outputFile, "");
    const previousEnv = {
      VERCEL_TOKEN: process.env.VERCEL_TOKEN,
      VERCEL_PROJECT_ID: process.env.VERCEL_PROJECT_ID,
      VERCEL_ORG_ID: process.env.VERCEL_ORG_ID,
      GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
    };
    process.env.VERCEL_TOKEN = "test-token";
    process.env.VERCEL_PROJECT_ID = "prj_test";
    delete process.env.VERCEL_ORG_ID;
    process.env.GITHUB_OUTPUT = outputFile;
    mockGlobalFetch(() => new Response("Not found", { status: 404 }));

    try {
      await expect(emitRollbackTarget()).rejects.toThrow("Vercel API");
    } finally {
      if (previousEnv.VERCEL_TOKEN === undefined) {
        delete process.env.VERCEL_TOKEN;
      } else {
        process.env.VERCEL_TOKEN = previousEnv.VERCEL_TOKEN;
      }
      if (previousEnv.VERCEL_PROJECT_ID === undefined) {
        delete process.env.VERCEL_PROJECT_ID;
      } else {
        process.env.VERCEL_PROJECT_ID = previousEnv.VERCEL_PROJECT_ID;
      }
      if (previousEnv.VERCEL_ORG_ID === undefined) {
        delete process.env.VERCEL_ORG_ID;
      } else {
        process.env.VERCEL_ORG_ID = previousEnv.VERCEL_ORG_ID;
      }
      if (previousEnv.GITHUB_OUTPUT === undefined) {
        delete process.env.GITHUB_OUTPUT;
      } else {
        process.env.GITHUB_OUTPUT = previousEnv.GITHUB_OUTPUT;
      }
    }

    expect(await Bun.file(outputFile).text()).toBe("");
  });

  test("rolls back with the Vercel rollback operation instead of promoting", async () => {
    const scriptPath = fileURLToPath(
      new URL("./production-release.ts", import.meta.url)
    );
    const vercelApiFixturePath = fileURLToPath(
      new URL("./production-release.vercel-api-fixture.ts", import.meta.url)
    );
    const workspaceRoot = resolve(import.meta.dir, "../..");
    const fakeBin = mkdtempSync(join(tmpdir(), "release-cli-"));
    const recordFile = join(fakeBin, "invocations.log");
    writeFileSync(
      join(fakeBin, "bunx"),
      `#!/bin/sh\nprintf '%s\\n' "$@" >> "$RECORD_FILE"\nexit 0\n`,
      { mode: 0o755 }
    );

    const result = await runCommand(
      [
        process.execPath,
        "--preload",
        vercelApiFixturePath,
        scriptPath,
        "rollback",
        "--url",
        "https://staged.vercel.app",
      ],
      {
        cwd: workspaceRoot,
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH}`,
          RECORD_FILE: recordFile,
          VERCEL_TOKEN: "synthetic-token",
          VERCEL_PROJECT_ID: "synthetic-project",
          PRODUCTION_ALIASES: requiredProductionAliases.join(","),
        },
        timeoutMs: 20_000,
      }
    );

    // The rollback command shells out through bunx; the invocation record is
    // the observable command construction.
    const recorded = readFileSync(recordFile, "utf8");
    rmSync(fakeBin, { recursive: true, force: true });
    expect(result).toMatchObject({
      exitCode: 0,
      signalCode: null,
      timedOut: false,
    });
    expect(recorded).toContain("vercel@54.9.1");
    expect(recorded).toContain("rollback");
    expect(recorded).toContain("https://staged.vercel.app");
    expect(recorded).not.toContain("promote");
  });

  type DeploymentState = "baseline" | "staged";

  const promotionEnvironment = () => {
    const requests: { readonly method: string; readonly url: URL }[] = [];
    let postStatus = 202;
    let clock = 0;
    let baselineDeployment: { readonly id: string; readonly url: string } = {
      id: "dpl_baseline",
      url: "https://workspace-baseline.vercel.app",
    };
    let aliasServes: (now: number) => DeploymentState = () => "baseline";
    let customDomainServes: (
      now: number
    ) => DeploymentState | "missing" | "follow" = () => "follow";
    let splitAliasPages = false;
    const persisted: string[] = [];
    const stagedDeployment = {
      id: "dpl_staged",
      url: "workspace-staged.vercel.app",
    } as const;
    const customDomainStateAt = (now: number): DeploymentState | "missing" => {
      const state = customDomainServes(now);
      return state === "follow" ? aliasServes(now) : state;
    };
    const deploymentFor = (state: DeploymentState) =>
      state === "baseline" ? baselineDeployment : stagedDeployment;
    const aliasRow = (alias: string, state: DeploymentState | "missing") => {
      if (state === "missing") return undefined;
      const deployment = deploymentFor(state);
      return { alias, deploymentId: deployment.id, deployment };
    };
    const mockFetch: typeof globalThis.fetch = (input, init) => {
      const url = new URL(input.toString());
      requests.push({
        method: (init?.method ?? "GET").toUpperCase(),
        url,
      });
      if (url.pathname.startsWith("/v10/projects/prj_test/promote/")) {
        return Promise.resolve(new Response(null, { status: postStatus }));
      }
      if (url.pathname === "/v13/deployments/workspace-staged.vercel.app") {
        return Promise.resolve(
          jsonResponse({
            id: "dpl_staged",
            projectId: "prj_test",
            target: "production",
            readyState: "READY",
            url: "workspace-staged.vercel.app",
            crons: vercelConfig.crons,
          })
        );
      }
      if (url.pathname === "/v4/aliases/deskohub-workspace-site.vercel.app") {
        return Promise.resolve(
          jsonResponse({
            projectId: "prj_test",
            deployment: deploymentFor(aliasServes(clock)),
          })
        );
      }
      if (url.pathname === "/v4/aliases") {
        if (splitAliasPages) {
          const until = url.searchParams.get("until");
          if (until === null) {
            return Promise.resolve(
              jsonResponse({
                aliases: [
                  aliasRow("workspace.deskohub.cz", customDomainStateAt(clock)),
                ].filter((row) => row !== undefined),
                pagination: { count: 1, next: 123 },
              })
            );
          }
          return Promise.resolve(
            jsonResponse({
              aliases: [
                aliasRow(
                  "deskohub-workspace-site.vercel.app",
                  aliasServes(clock)
                ),
              ].filter((row) => row !== undefined),
              pagination: { count: 1, next: null },
            })
          );
        }
        const rows = [
          aliasRow("deskohub-workspace-site.vercel.app", aliasServes(clock)),
          aliasRow("workspace.deskohub.cz", customDomainStateAt(clock)),
        ].filter((row) => row !== undefined);
        return Promise.resolve(
          jsonResponse({
            aliases: rows,
            pagination: { count: rows.length, next: null },
          })
        );
      }
      return Promise.resolve(new Response("Not found", { status: 404 }));
    };
    return {
      requests,
      persisted,
      setPostStatus: (status: number) => {
        postStatus = status;
      },
      rebaseProduction: (baseline: {
        readonly id: string;
        readonly url: string;
      }) => {
        baselineDeployment = baseline;
      },
      serveAliasUntil: (flipClock: number) => {
        aliasServes = (now) => (now < flipClock ? "baseline" : "staged");
      },
      serveStagedAliasImmediately: () => {
        aliasServes = () => "staged";
      },
      restoreBaselineAlias: () => {
        aliasServes = () => "baseline";
      },
      keepCustomDomainOnBaseline: () => {
        customDomainServes = () => "baseline";
      },
      keepCustomDomainOnStaged: () => {
        customDomainServes = () => "staged";
      },
      dropCustomDomainAlias: () => {
        customDomainServes = () => "missing";
      },
      splitAliasPagesIntoTwoRequests: () => {
        splitAliasPages = true;
      },
      mockFetch,
      requestsMade: () =>
        requests.map(({ method, url }) => `${method} ${url.pathname}`),
      virtualDeps: {
        sleep: (ms: number) => {
          clock += ms;
          return Promise.resolve();
        },
        now: () => clock,
      },
      persistDeps: {
        persist: (output: string) => {
          persisted.push(output);
          return Promise.resolve();
        },
      },
    };
  };

  const promote = (
    environment: ReturnType<typeof promotionEnvironment>,
    overrides: Partial<Parameters<typeof promoteStagedDeployment>[0]> = {},
    deps: Partial<Parameters<typeof promoteStagedDeployment>[1]> = {}
  ) =>
    promoteStagedDeployment(
      {
        stagedUrl: "https://workspace-staged.vercel.app",
        token: "token",
        projectId: "prj_test",
        teamId: "team_test",
        pollDeadlineMilliseconds: 60_000,
        pollIntervalMilliseconds: 30_000,
        ...overrides,
      },
      { ...environment.virtualDeps, ...environment.persistDeps, ...deps }
    ).catch((error: Error) => {
      throw new Error(error.message);
    });

  test("promotes a ready staged deployment and reports success once every production alias serves it", async () => {
    const environment = promotionEnvironment();
    environment.serveAliasUntil(30_000);
    mockGlobalFetch(environment.mockFetch);

    const outcome = await promote(environment);

    expect(outcome).toEqual({ promoted: true });
    expect(environment.requestsMade()).toContain(
      "POST /v10/projects/prj_test/promote/dpl_staged"
    );
    expect(environment.persisted[0]).toBe(
      "baseline_url=https://workspace-baseline.vercel.app\nbaseline_id=dpl_baseline\n"
    );
    expect(environment.persisted).toContain(
      "promoted=true\npromoted_id=dpl_staged\npromotion_state=promoted\n"
    );
  });

  test("confirms promotion across every production alias, following alias pagination", async () => {
    const environment = promotionEnvironment();
    environment.serveAliasUntil(30_000);
    environment.splitAliasPagesIntoTwoRequests();
    mockGlobalFetch(environment.mockFetch);

    const outcome = await promote(environment);

    expect(outcome).toEqual({ promoted: true });
    const aliasRequests = environment.requests.filter(
      (request) => request.url.pathname === "/v4/aliases"
    );
    expect(aliasRequests.length).toBeGreaterThanOrEqual(2);
    expect(
      aliasRequests.some(
        (request) => request.url.searchParams.get("until") === "123"
      )
    ).toBe(true);
  });

  test("refuses to promote before the staged deployment reports ready", async () => {
    const environment = promotionEnvironment();
    mockGlobalFetch((input, init) => {
      const url = new URL(input.toString());
      if (
        (init?.method ?? "GET") === "GET" &&
        url.pathname === "/v13/deployments/workspace-staged.vercel.app"
      ) {
        return Promise.resolve(
          jsonResponse({
            id: "dpl_staged",
            projectId: "prj_test",
            target: "production",
            readyState: "BUILDING",
            url: "workspace-staged.vercel.app",
            crons: [],
          })
        );
      }
      return environment.mockFetch(input, init);
    });

    await expect(promote(environment)).rejects.toThrow("READY");
    expect(
      environment.requestsMade().some((request) => request.startsWith("POST"))
    ).toBe(false);
    expect(environment.persisted).toEqual([]);
  });

  test("does not request a promotion when the canonical alias already serves the staged deployment", async () => {
    const environment = promotionEnvironment();
    environment.serveStagedAliasImmediately();
    mockGlobalFetch(environment.mockFetch);

    const outcome = await promote(environment);

    expect(outcome).toEqual({ promoted: true });
    expect(
      environment.requestsMade().some((request) => request.startsWith("POST"))
    ).toBe(false);
  });

  test("fails without recovery when Vercel definitively rejects the promotion request", async () => {
    const environment = promotionEnvironment();
    environment.setPostStatus(409);
    mockGlobalFetch(environment.mockFetch);
    const rollback = mock((_: string) => Promise.resolve());

    await expect(promote(environment, {}, { rollback })).rejects.toThrow(
      "rejected the promotion request"
    );

    expect(rollback).not.toHaveBeenCalled();
    expect(environment.persisted).toContain("promotion_state=rejected\n");
  });

  test("rejects a rollback URL that resolves to a different deployment ID", async () => {
    const wrongUrl = "https://workspace-wrong.vercel.app";
    mockGlobalFetch(() =>
      Promise.resolve(
        jsonResponse({
          id: "dpl_wrong",
          projectId: "prj_test",
          target: "production",
          readyState: "READY",
          url: "workspace-wrong.vercel.app",
          crons: [],
        })
      )
    );

    await expect(
      verifyCutoverInputs({
        stagedUrl: "https://workspace-staged.vercel.app",
        recordedBaseline: { id: "dpl_baseline", url: wrongUrl },
        token: "token",
        projectId: "prj_test",
        teamId: "team_test",
      })
    ).rejects.toThrow("rollback URL and deployment ID disagree");
  });

  test("accepts a URL-only baseline verified against production aliases", async () => {
    const baselineHost = "workspace-baseline.vercel.app";
    const environment = promotionEnvironment();
    mockGlobalFetch((input, init) => {
      if (
        new URL(input.toString()).pathname ===
        `/v13/deployments/${baselineHost}`
      ) {
        return Promise.resolve(
          jsonResponse({
            id: "dpl_baseline",
            projectId: "prj_test",
            target: "production",
            readyState: "READY",
            url: baselineHost,
          })
        );
      }
      return environment.mockFetch(input, init);
    });

    await verifyCutoverInputs({
      stagedUrl: "https://workspace-staged.vercel.app",
      recordedBaseline: { id: null, url: baselineHost },
      token: "token",
      projectId: "prj_test",
      teamId: "team_test",
      pollDeadlineMilliseconds: 500,
    });
  });

  test("rejects an untyped response from the canonical RPC probe", async () => {
    const canonical = "https://workspace.deskohub.cz";
    mockGlobalFetch((input, init) => {
      expect(new URL(input.toString()).origin).toBe(canonical);
      expect(
        new Headers(init?.headers).get("x-vercel-protection-bypass")
      ).toBeNull();
      return Promise.resolve(new Response("{}", { status: 400 }));
    });
    await expect(
      assertEmailPreferencesRpcReady(canonical, undefined)
    ).rejects.toThrow("did not return a typed rejection");
  });

  test("defers an HTTP 408 to the coordinated rollback owner", async () => {
    const environment = promotionEnvironment();
    environment.setPostStatus(408);
    mockGlobalFetch(environment.mockFetch);
    const rollback = mock((_: string) => Promise.resolve());

    await expect(
      promote(
        environment,
        {
          recordedBaseline: {
            id: "dpl_baseline",
            url: "https://workspace-baseline.vercel.app",
          },
        },
        { rollback }
      )
    ).rejects.toThrow("requires rollback");

    expect(environment.persisted).toContain(
      "promotion_state=possibly-started\n"
    );
    expect(environment.persisted).toContain(
      "promotion_state=recovery-needed\n"
    );
    expect(rollback).not.toHaveBeenCalled();
  });

  test("does not declare promotion while the custom production domain still serves the baseline", async () => {
    const environment = promotionEnvironment();
    environment.serveAliasUntil(30_000);
    environment.keepCustomDomainOnBaseline();
    mockGlobalFetch(environment.mockFetch);
    const rollbackUrls: string[] = [];
    const rollback = mock((url: string) => {
      rollbackUrls.push(url);
      environment.restoreBaselineAlias();
      return Promise.resolve();
    });

    await expect(promote(environment, {}, { rollback })).rejects.toThrow(
      "ambiguous"
    );

    expect(rollbackUrls).toEqual(["https://workspace-baseline.vercel.app"]);
    expect(environment.persisted).toContain("promotion_state=restored\n");
  });

  test("fails the release when the custom production domain alias is missing from the Vercel project", async () => {
    const environment = promotionEnvironment();
    environment.serveAliasUntil(30_000);
    environment.dropCustomDomainAlias();
    mockGlobalFetch(environment.mockFetch);
    const rollbackUrls: string[] = [];
    const rollback = mock((url: string) => {
      rollbackUrls.push(url);
      environment.restoreBaselineAlias();
      return Promise.resolve();
    });

    await expect(promote(environment, {}, { rollback })).rejects.toThrow(
      "workspace.deskohub.cz"
    );

    expect(rollbackUrls).toEqual(["https://workspace-baseline.vercel.app"]);
    expect(environment.persisted).not.toContain("promotion_state=restored\n");
    expect(environment.persisted).toContain(
      "promotion_state=recovery-needed\n"
    );
  });

  test("does not persist restored when rollback recovers the project alias but the customer domain still serves the staged deployment", async () => {
    const environment = promotionEnvironment();
    environment.serveAliasUntil(30_000);
    environment.keepCustomDomainOnBaseline();
    mockGlobalFetch(environment.mockFetch);
    const rollbackUrls: string[] = [];
    const rollback = mock((url: string) => {
      rollbackUrls.push(url);
      environment.restoreBaselineAlias();
      environment.keepCustomDomainOnStaged();
      return Promise.resolve();
    });

    await expect(promote(environment, {}, { rollback })).rejects.toThrow(
      "verification"
    );

    expect(rollbackUrls).toEqual(["https://workspace-baseline.vercel.app"]);
    expect(environment.persisted).not.toContain("promotion_state=restored\n");
    expect(environment.persisted).toContain(
      "promotion_state=recovery-needed\n"
    );
  });

  test("rolls back to the baseline and verifies before failing an ambiguous promotion", async () => {
    const environment = promotionEnvironment();
    environment.setPostStatus(503);
    // One ordered log of persisted outputs, the promotion request, and the
    // rollback proves recovery data lands before the remote side effect.
    const events: string[] = [];
    mockGlobalFetch((input, init) => {
      if ((init?.method ?? "GET").toUpperCase() === "POST") {
        events.push("promotion request");
      }
      return environment.mockFetch(input, init);
    });
    const rollbackUrls: string[] = [];
    const rollback = mock((url: string) => {
      rollbackUrls.push(url);
      events.push("rollback");
      return Promise.resolve();
    });
    const persist = async (output: string) => {
      events.push(`persist ${output}`);
      await environment.persistDeps.persist(output);
    };

    await expect(
      promote(environment, {}, { rollback, persist })
    ).rejects.toThrow("rolled back");

    expect(rollbackUrls).toEqual(["https://workspace-baseline.vercel.app"]);
    expect(events.slice(0, 3)).toEqual([
      "persist baseline_url=https://workspace-baseline.vercel.app\nbaseline_id=dpl_baseline\n",
      "persist promotion_state=possibly-started\n",
      "promotion request",
    ]);
    expect(
      events.indexOf("persist promotion_state=restored\n")
    ).toBeGreaterThan(events.indexOf("rollback"));
  });

  test("recovers to the immediate pre-request baseline, never the pre-build retained target", async () => {
    const environment = promotionEnvironment();
    environment.setPostStatus(503);
    mockGlobalFetch(environment.mockFetch);
    const retained = await resolveProductionRollbackTarget(
      "token",
      "prj_test",
      "team_test"
    );
    environment.rebaseProduction({
      id: "dpl_rebased",
      url: "https://workspace-rebased.vercel.app",
    });
    const rollbackUrls: string[] = [];
    const rollback = mock((url: string) => {
      rollbackUrls.push(url);
      environment.restoreBaselineAlias();
      return Promise.resolve();
    });

    await expect(promote(environment, {}, { rollback })).rejects.toThrow(
      "rolled back"
    );

    expect(retained.url).toBe("https://workspace-baseline.vercel.app");
    expect(rollbackUrls).toEqual(["https://workspace-rebased.vercel.app"]);
    expect(environment.persisted[0]).toBe(
      "baseline_url=https://workspace-rebased.vercel.app\nbaseline_id=dpl_rebased\n"
    );
  });

  test("refuses coordinated promotion when production has moved since baseline capture", async () => {
    const environment = promotionEnvironment();
    mockGlobalFetch(environment.mockFetch);
    const recordedBaseline = await resolveProductionRollbackTarget(
      "token",
      "prj_test",
      "team_test"
    );
    environment.rebaseProduction({
      id: "dpl_rebased",
      url: "https://workspace-rebased.vercel.app",
    });

    await expect(promote(environment, { recordedBaseline })).rejects.toThrow(
      "changed after the rollback baseline was recorded"
    );

    expect(
      environment.requestsMade().some((request) => request.startsWith("POST"))
    ).toBe(false);
    expect(environment.persisted).toEqual([]);
  });

  test("fails rollback verification while the customer domain still serves the staged deployment", async () => {
    const environment = promotionEnvironment();
    environment.restoreBaselineAlias();
    environment.keepCustomDomainOnStaged();
    mockGlobalFetch(environment.mockFetch);

    await expect(
      verifyCanonicalAliasServes(
        { id: "dpl_baseline", url: "https://workspace-baseline.vercel.app" },
        {
          token: "token",
          projectId: "prj_test",
          teamId: "team_test",
          pollDeadlineMilliseconds: 60_000,
          pollIntervalMilliseconds: 30_000,
        },
        environment.virtualDeps
      )
    ).rejects.toThrow("verification");
  });

  test("fails rollback verification when the customer domain alias is missing", async () => {
    const environment = promotionEnvironment();
    environment.restoreBaselineAlias();
    environment.dropCustomDomainAlias();
    mockGlobalFetch(environment.mockFetch);

    await expect(
      verifyCanonicalAliasServes(
        { id: "dpl_baseline", url: "https://workspace-baseline.vercel.app" },
        {
          token: "token",
          projectId: "prj_test",
          teamId: "team_test",
          pollDeadlineMilliseconds: 60_000,
          pollIntervalMilliseconds: 30_000,
        },
        environment.virtualDeps
      )
    ).rejects.toThrow("workspace.deskohub.cz");
  });

  test("verifies rollback by deployment id when alias rows omit the nested deployment", async () => {
    mockGlobalFetch((input) => {
      const url = new URL(input.toString());
      if (url.pathname === "/v4/aliases") {
        return Promise.resolve(
          jsonResponse({
            aliases: [
              {
                alias: "deskohub-workspace-site.vercel.app",
                deploymentId: "dpl_baseline",
              },
              {
                alias: "workspace.deskohub.cz",
                deploymentId: "dpl_baseline",
              },
            ],
            pagination: { count: 2, next: null },
          })
        );
      }
      return Promise.resolve(new Response("Not found", { status: 404 }));
    });

    let clock = 0;
    await expect(
      verifyCanonicalAliasServes(
        { id: "dpl_baseline", url: "https://workspace-baseline.vercel.app" },
        {
          token: "token",
          projectId: "prj_test",
          teamId: "team_test",
          pollDeadlineMilliseconds: 60_000,
          pollIntervalMilliseconds: 30_000,
        },
        {
          sleep: (ms: number) => {
            clock += ms;
            return Promise.resolve();
          },
          now: () => clock,
        }
      )
    ).resolves.toBeUndefined();
  });

  test("fails rollback verification when an id-only alias row serves a different deployment", async () => {
    mockGlobalFetch((input) => {
      const url = new URL(input.toString());
      if (url.pathname === "/v4/aliases") {
        return Promise.resolve(
          jsonResponse({
            aliases: [
              {
                alias: "deskohub-workspace-site.vercel.app",
                deploymentId: "dpl_staged",
              },
              { alias: "workspace.deskohub.cz", deploymentId: "dpl_staged" },
            ],
            pagination: { count: 2, next: null },
          })
        );
      }
      return Promise.resolve(new Response("Not found", { status: 404 }));
    });

    let clock = 0;
    await expect(
      verifyCanonicalAliasServes(
        { id: "dpl_baseline", url: "https://workspace-baseline.vercel.app" },
        {
          token: "token",
          projectId: "prj_test",
          teamId: "team_test",
          pollDeadlineMilliseconds: 60_000,
          pollIntervalMilliseconds: 30_000,
        },
        {
          sleep: (ms: number) => {
            clock += ms;
            return Promise.resolve();
          },
          now: () => clock,
        }
      )
    ).rejects.toThrow("Rollback verification failed");
  });

  test("validates every staged cron definition without consulting the live baseline", async () => {
    const requests: URL[] = [];
    mockGlobalFetch((input) => {
      const url = new URL(input.toString());
      requests.push(url);
      if (url.pathname.startsWith("/v9/projects/")) {
        return Promise.resolve(
          jsonResponse({
            id: "prj_test",
            crons: {
              deploymentId: "dpl_baseline",
              definitions: [
                {
                  path: "/api/cron/workspace/reservation-holds",
                  schedule: "0 0 * * *",
                },
              ],
            },
          })
        );
      }
      return Promise.resolve(
        jsonResponse({
          id: "dpl_staged",
          projectId: "prj_test",
          target: "production",
          readyState: "READY",
          url: "deskohub-workspace-site-a1b2c3d4e-deskohub-bar.vercel.app",
          crons: vercelConfig.crons,
        })
      );
    });

    await expect(
      assertStagedDeploymentCrons(
        stagedDeploymentUrl,
        "prj_test",
        "token",
        "team_test"
      )
    ).resolves.toBeUndefined();

    expect(requests).toHaveLength(1);
    expect(requests[0]?.pathname).toBe(
      "/v13/deployments/deskohub-workspace-site-a1b2c3d4e-deskohub-bar.vercel.app"
    );
    expect(requests[0]?.searchParams.get("teamId")).toBe("team_test");
    expect(
      requests.some((url) => url.pathname.startsWith("/v9/projects/"))
    ).toBe(false);
  });

  test("rejects a staged cron response for another project or target", async () => {
    for (const identity of [
      { projectId: "prj_other", target: "production" },
      { projectId: "prj_test", target: "preview" },
    ]) {
      mockGlobalFetch(() =>
        Promise.resolve(
          jsonResponse({
            id: "dpl_staged",
            ...identity,
            readyState: "READY",
            url: "deskohub-workspace-site-a1b2c3d4e-deskohub-bar.vercel.app",
            crons: vercelConfig.crons,
          })
        )
      );

      await expect(
        assertStagedDeploymentCrons(
          stagedDeploymentUrl,
          "prj_test",
          "token",
          undefined
        )
      ).rejects.toThrow(
        identity.projectId === "prj_test" ? "production" : "project"
      );
    }
  });

  test("rejects a staged cron with a missing or incorrect schedule", async () => {
    mockGlobalFetch(() =>
      Promise.resolve(
        jsonResponse({
          id: "dpl_staged",
          projectId: "prj_test",
          target: "production",
          readyState: "READY",
          url: "deskohub-workspace-site-a1b2c3d4e-deskohub-bar.vercel.app",
          crons: [
            {
              path: "/api/cron/workspace/reservation-holds",
              schedule: "0 0 * * *",
            },
            {
              path: "/api/cron/workspace/auth-cleanup",
              schedule: "0 3 * * *",
            },
          ],
        })
      )
    );

    await expect(
      assertStagedDeploymentCrons(
        stagedDeploymentUrl,
        "prj_test",
        "token",
        undefined
      )
    ).rejects.toThrow("17 3 * * *");
  });

  test("rejects a staged deployment missing any configured cron", async () => {
    for (const missing of vercelConfig.crons) {
      mockGlobalFetch(() =>
        Promise.resolve(
          jsonResponse({
            id: "dpl_staged",
            projectId: "prj_test",
            target: "production",
            readyState: "READY",
            url: "deskohub-workspace-site-a1b2c3d4e-deskohub-bar.vercel.app",
            crons: vercelConfig.crons.filter((cron) => cron !== missing),
          })
        )
      );

      await expect(
        assertStagedDeploymentCrons(
          stagedDeploymentUrl,
          "prj_test",
          "token",
          undefined
        )
      ).rejects.toThrow(`${missing.path} (${missing.schedule})`);
    }
  });

  test("rejects a staged deployment lookup that does not match the exact URL", async () => {
    mockGlobalFetch(() =>
      Promise.resolve(
        jsonResponse({
          id: "dpl_other",
          projectId: "prj_test",
          target: "production",
          readyState: "READY",
          url: "another-deployment.vercel.app",
          crons: vercelConfig.crons,
        })
      )
    );

    await expect(
      assertStagedDeploymentCrons(
        stagedDeploymentUrl,
        "prj_test",
        "token",
        undefined
      )
    ).rejects.toThrow("different deployment URL");
  });

  test("waits for the live project cron deployment and definitions to converge", async () => {
    let clock = 0;
    let requests = 0;
    const requestedUrls: URL[] = [];
    mockGlobalFetch((input) => {
      const url = new URL(input.toString());
      requestedUrls.push(url);
      requests += 1;
      const updated = requests > 1;
      return Promise.resolve(
        jsonResponse({
          id: "prj_test",
          crons: {
            deploymentId: updated ? "dpl_staged" : "dpl_baseline",
            definitions: updated
              ? vercelConfig.crons
              : [
                  {
                    path: "/api/cron/workspace/reservation-holds",
                    schedule: "0 0 * * *",
                  },
                ],
          },
        })
      );
    });

    await expect(
      assertLiveProjectCrons(
        "dpl_staged",
        {
          token: "token",
          projectId: "prj_test",
          teamId: "team_test",
          pollDeadlineMilliseconds: 100,
          pollIntervalMilliseconds: 10,
        },
        {
          sleep: async (ms) => {
            clock += ms;
          },
          now: () => clock,
        }
      )
    ).resolves.toBeUndefined();

    expect(requests).toBe(2);
    expect(requestedUrls[0]?.pathname).toBe("/v9/projects/prj_test");
    expect(requestedUrls[0]?.searchParams.get("teamId")).toBe("team_test");
  });

  test("fails live cron verification closed for another project or missing schedule", async () => {
    let clock = 0;
    const verifyLive = () =>
      assertLiveProjectCrons(
        "dpl_staged",
        {
          token: "token",
          projectId: "prj_test",
          teamId: undefined,
          pollDeadlineMilliseconds: 2,
          pollIntervalMilliseconds: 1,
        },
        {
          sleep: async (ms) => {
            clock += ms;
          },
          now: () => clock,
        }
      );

    mockGlobalFetch(() =>
      Promise.resolve(
        jsonResponse({
          id: "prj_other",
          crons: {
            deploymentId: "dpl_staged",
            definitions: [],
          },
        })
      )
    );
    await expect(verifyLive()).rejects.toThrow("different Vercel project");

    mockGlobalFetch(() =>
      Promise.resolve(
        jsonResponse({
          id: "prj_test",
          crons: {
            deploymentId: "dpl_staged",
            definitions: [
              {
                path: "/api/cron/workspace/reservation-holds",
                schedule: "0 0 * * *",
              },
            ],
          },
        })
      )
    );
    await expect(verifyLive()).rejects.toThrow("auth-cleanup");
  });

  test("bounds stalled live cron requests and body consumption by the overall deadline", async () => {
    for (const stall of ["request", "body"] as const) {
      let clock = 0;
      let requestSignal: AbortSignal | undefined;
      mockGlobalFetch((_input, init) => {
        requestSignal = init?.signal ?? undefined;
        if (stall === "request") {
          return new Promise<Response>(() => {});
        }

        const response = new Response(null, { status: 200 });
        Object.defineProperty(response, "json", {
          value: () => new Promise<unknown>(() => {}),
        });
        return Promise.resolve(response);
      });

      const deadlineTimer = (milliseconds: number) => ({
        promise: Promise.resolve().then(() => {
          clock += milliseconds;
        }),
        cancel: () => {},
      });

      await expect(
        assertLiveProjectCrons(
          "dpl_staged",
          {
            token: "token",
            projectId: "prj_test",
            teamId: undefined,
            pollDeadlineMilliseconds: 5,
          },
          { now: () => clock, deadlineTimer }
        )
      ).rejects.toThrow("deadline");

      expect(requestSignal?.aborted).toBe(true);
    }
  });

  test("rejects valid live cron data completed after the deadline", async () => {
    let clock = 0;
    mockGlobalFetch(() => {
      clock = 11;
      return Promise.resolve(
        jsonResponse({
          id: "prj_test",
          crons: {
            deploymentId: "dpl_staged",
            definitions: vercelConfig.crons,
          },
        })
      );
    });

    await expect(
      assertLiveProjectCrons(
        "dpl_staged",
        {
          token: "token",
          projectId: "prj_test",
          teamId: undefined,
          pollDeadlineMilliseconds: 10,
        },
        {
          now: () => clock,
          deadlineTimer: () => ({
            promise: new Promise<void>(() => {}),
            cancel: () => {},
          }),
        }
      )
    ).rejects.toThrow("deadline");
  });

  test("caps live cron polling sleep at the remaining deadline", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    mockGlobalFetch(() =>
      Promise.resolve(
        jsonResponse({
          id: "prj_test",
          crons: {
            deploymentId: "dpl_baseline",
            definitions: [],
          },
        })
      )
    );

    await expect(
      assertLiveProjectCrons(
        "dpl_staged",
        {
          token: "token",
          projectId: "prj_test",
          teamId: undefined,
          pollDeadlineMilliseconds: 3,
          pollIntervalMilliseconds: 10,
        },
        {
          now: () => clock,
          sleep: async (milliseconds) => {
            sleeps.push(milliseconds);
            clock += milliseconds;
          },
        }
      )
    ).rejects.toThrow("deadline");

    expect(sleeps).toEqual([3]);
  });
});
