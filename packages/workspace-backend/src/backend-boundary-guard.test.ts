import { expect, test } from "bun:test";
import { dirname, relative } from "node:path";

/**
 * The backend runs in the Workspace API container as well as the Next app, so
 * its modules never load Next, its `server-only` marker or Vercel SDKs. Test
 * modules are included: a test that needs one belongs to the app. Load-time
 * `Temporal` reads are guarded by the app's `shared/polyfills/temporal.test.ts`.
 */
const hostOnlySpecifier = /^(?:next|server-only|@vercel\/[^/]+)(?:\/|$)/;

const sourceOf = (path: string) =>
  Bun.file(`${import.meta.dir}/${path}`).text();

/** What a module imports at runtime, without its type-only imports. */
const runtimeImports = async (
  path: string,
  readSource: (path: string) => Promise<string> = sourceOf
) =>
  new Bun.Transpiler({ loader: path.endsWith("x") ? "tsx" : "ts" })
    .scanImports(await readSource(path))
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

/** What each module the application RPC handlers load imports from this package. */
const applicationRpcImports = async (readSource = sourceOf) => {
  const importers = new Map<string, readonly string[]>();
  const pending = ["application-rpc.ts"];
  for (const path of pending) {
    if (importers.has(path)) continue;
    const imports = (await runtimeImports(path, readSource))
      // The package root re-exports the Workspace API's own composition.
      .filter((specifier) =>
        /^(?:\.|@deskohub\/workspace-backend(?:\/|$))/.test(specifier)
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
  return importers;
};

const choosingStandaloneHost = (
  importers: ReadonlyMap<string, readonly string[]>
) =>
  [...importers]
    .filter(([, imports]) =>
      imports.some((file) => standaloneHostModules.includes(file))
    )
    .map(([path]) => path)
    .sort();

// The Workspace API's own sign-in, in the module that declares its services.
const standaloneSignIn = "features/account/auth/container-auth.ts";

test("the application RPC handlers leave their queue, flags and database to the host", async () => {
  const importers = await applicationRpcImports();

  expect(importers.has("features/checkout/checkout-rpc-handlers.ts")).toBe(
    true
  );
  expect(choosingStandaloneHost(importers)).toEqual([standaloneSignIn]);
});

test.each([
  ["the package root", "@deskohub/workspace-backend", "index.ts"],
  [
    "a package subpath",
    "@deskohub/workspace-backend/standalone-backend-host",
    "features/checkout/checkout-rpc-handlers.ts",
  ],
  [
    "a relative path",
    "../../workspace-backend",
    "features/checkout/checkout-rpc-handlers.ts",
  ],
])(
  "a handler that reaches the Workspace API's services through %s is found",
  async (_route, specifier, importer) => {
    const handler = "features/checkout/checkout-rpc-handlers.ts";
    const importers = await applicationRpcImports(async (path) => {
      const source = await sourceOf(path);
      return path === handler
        ? `import { chosen } from "${specifier}";\n${source}\nexport const used = chosen;`
        : source;
    });

    expect(choosingStandaloneHost(importers)).toContain(importer);
  }
);
