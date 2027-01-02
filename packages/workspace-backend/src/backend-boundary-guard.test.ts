import { expect, test } from "bun:test";
import { dirname, relative } from "node:path";

/**
 * The backend runs in the Workspace API container as well as the Next app, so
 * its modules never load Next, its `server-only` marker or Vercel SDKs. Test
 * modules are included: a test that needs one belongs to the app. Load-time
 * `Temporal` reads are guarded by the app's `shared/polyfills/temporal.test.ts`.
 */
const hostOnlySpecifier = /^(?:next|server-only|@vercel\/[^/]+)(?:\/|$)/;

/** What a module imports at runtime, without its type-only imports. */
const runtimeImports = async (path: string) =>
  new Bun.Transpiler({ loader: path.endsWith("x") ? "tsx" : "ts" })
    .scanImports(await Bun.file(`${import.meta.dir}/${path}`).text())
    .map(({ path: specifier }) => specifier);

test("backend modules never import Next, server-only or Vercel packages", async () => {
  const paths = await Array.fromAsync(
    new Bun.Glob("**/*.{ts,tsx,mts,cts}").scan({ cwd: import.meta.dir })
  );
  expect(paths.length).toBeGreaterThan(0);
  const findings: string[] = [];
  for (const path of paths) {
    for (const specifier of await runtimeImports(path)) {
      if (hostOnlySpecifier.test(specifier))
        findings.push(`${path}: ${specifier}`);
    }
  }
  expect(findings).toEqual([]);
});

test("the guard matches host-only specifiers and nothing else", () => {
  expect(
    [
      "next",
      "next/cache",
      "server-only",
      "@vercel/functions",
      "nextjs-x",
      "@vercelx/y",
    ].filter((specifier) => hostOnlySpecifier.test(specifier))
  ).toEqual(["next", "next/cache", "server-only", "@vercel/functions"]);
});

/** The services only the Workspace API process may choose. */
const standaloneHostModules = [
  "db/container-database.ts",
  "features/feature-flags/backend/standalone-feature-flag-sources.ts",
  "shared/backend/queue/configured-cloud-tasks-publisher.ts",
  "standalone-backend-host.ts",
  "workspace-backend.ts",
];

test("the application RPC handlers leave their queue, flags and database to the host", async () => {
  const importers = new Map<string, readonly string[]>();
  const pending = ["application-rpc.ts"];
  for (const path of pending) {
    if (importers.has(path)) continue;
    const imports = (await runtimeImports(path))
      .filter((specifier) =>
        /^(?:\.|@deskohub\/workspace-backend\/)/.test(specifier)
      )
      .map((specifier) =>
        relative(
          import.meta.dir,
          Bun.resolveSync(specifier, dirname(`${import.meta.dir}/${path}`))
        )
      )
      .filter((file) => /\.tsx?$/.test(file));
    importers.set(path, imports);
    pending.push(...imports);
  }
  expect(importers.has("features/checkout/checkout-rpc-handlers.ts")).toBe(
    true
  );

  const fixed = [...importers]
    .filter(([, imports]) =>
      imports.some((file) => standaloneHostModules.includes(file))
    )
    .map(([path]) => path);
  expect(fixed.sort()).toEqual([
    // The Workspace API's own sign-in, in the module that declares its services.
    "features/account/auth/container-auth.ts",
    // Unattended reminders read live definitions in every process, including
    // the website, and run where no host registered flag sources.
    "features/email-campaigns/automation/backend/pass-reminder-release.ts",
  ]);
});
