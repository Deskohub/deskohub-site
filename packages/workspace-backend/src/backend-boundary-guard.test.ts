import { expect, test } from "bun:test";

/**
 * The backend runs in the Workspace API container as well as the Next app, so
 * its modules never load Next, its `server-only` marker or Vercel SDKs. Test
 * modules are included: a test that needs one belongs to the app. Load-time
 * `Temporal` reads are guarded by the app's `shared/polyfills/temporal.test.ts`.
 */
const hostOnlySpecifier = /^(?:next|server-only|@vercel\/[^/]+)(?:\/|$)/;

test("backend modules never import Next, server-only or Vercel packages", async () => {
  const paths = await Array.fromAsync(
    new Bun.Glob("**/*.{ts,tsx,mts,cts}").scan({ cwd: import.meta.dir })
  );
  expect(paths.length).toBeGreaterThan(0);
  const findings: string[] = [];
  for (const path of paths) {
    const transpiler = new Bun.Transpiler({
      loader: path.endsWith("x") ? "tsx" : "ts",
    });
    const imports = transpiler.scanImports(
      await Bun.file(`${import.meta.dir}/${path}`).text()
    );
    for (const { path: specifier } of imports) {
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
