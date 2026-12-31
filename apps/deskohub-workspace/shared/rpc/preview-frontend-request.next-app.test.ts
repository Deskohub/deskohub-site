import { expect, test } from "bun:test";
import { withNextAppFixture } from "@/shared/testing/next-app-fixture.test-utils";

// The fixture substitutes only the result of deployment verification. The
// startup and the requests run in separate bundles of one Next.js server.
const files = {
  "next.config.mjs": `export default { cacheComponents: true, experimental: { externalDir: true } };`,
  "source/env.ts": 'export const vercelHostStage: string = "preview";',
  "instrumentation.js": `
    export async function register() {
      if (process.env.NEXT_RUNTIME === "nodejs") {
        const { boot } = await import("./deployment");
        boot();
      }
    }
  `,
  "deployment.js": `
    import {
      currentPreviewFrontendRequest, registerPreviewFrontendSession,
    } from "@/shared/rpc/preview-frontend-request-scope.server";

    export function boot() {
      const session = Object.freeze({});
      const publicOrigin = "https://installed.example.test";
      registerPreviewFrontendSession(session, {
        isActive: () => true,
        publicOrigin,
        binding: Object.freeze({ installed: true }),
        mockCheckout: false,
        probeAuthorized: () => false,
      });
      globalThis.installedWebsite = {
        session,
        publicOrigin,
        current: currentPreviewFrontendRequest,
        settled: Promise.withResolvers(),
      };
    }
  `,
  "app/layout.jsx": `
    import { Suspense } from "react";
    export default function Root({ children }) {
      return <html><body><Suspense fallback={null}>{children}</Suspense></body></html>;
    }
  `,
  "app/page.jsx": `
    import { connection } from "next/server";
    import {
      currentPreviewFrontendRequest, runWithPreviewFrontendRequest,
    } from "@/shared/rpc/preview-frontend-request-scope.server";

    async function read() {
      await connection();
      const host = globalThis.installedWebsite;
      const request = new Request(host.publicOrigin);
      return runWithPreviewFrontendRequest(host.session, request, async () => {
        const caller = currentPreviewFrontendRequest();
        if (!caller?.isActive() || caller !== host.current()) throw Error("missing scope");
        return "paired";
      });
    }
    export async function generateMetadata() {
      return { title: "Website " + await read() };
    }
    export default async function Page() {
      return <main data-site={await read()} />;
    }
  `,
  "app/read/route.js": `
    import { after, connection } from "next/server";
    import {
      currentPreviewFrontendRequest, runWithPreviewFrontendRequest,
    } from "@/shared/rpc/preview-frontend-request-scope.server";

    export async function GET() {
      await connection();
      const host = globalThis.installedWebsite;
      if (!host) return Response.json({ problem: "startup" });
      const request = new Request(host.publicOrigin + "/read");
      const reply = runWithPreviewFrontendRequest(host.session, request, async () => {
        const startup = host.current();
        const caller = currentPreviewFrontendRequest();
        after(() => {
          host.settled.resolve({
            startup: host.current()?.isActive(),
            route: currentPreviewFrontendRequest()?.isActive(),
          });
        });
        return Response.json({
          active: caller?.isActive(),
          matched: caller?.record.session === host.session && caller === startup,
        });
      });
      return reply ?? Response.json({ problem: "unregistered" });
    }
  `,
  "app/result/route.js": `
    import { connection } from "next/server";
    import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";

    export async function GET() {
      await connection();
      const host = globalThis.installedWebsite;
      return Response.json({
        newRequest: currentPreviewFrontendRequest() === undefined,
        late: await host.settled.promise,
      });
    }
  `,
};

test("the page, metadata and route use the startup session and close access before after()", {
  timeout: 120_000,
}, async () => {
  await withNextAppFixture(
    { name: "installed-frontend-scope", mode: "production", files },
    async ({ url }) => {
      const read = async (path: string) => {
        const response = await fetch(url + path, {
          signal: AbortSignal.timeout(10_000),
        });
        expect(response.status).toBe(200);
        return response.json();
      };
      const page = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain("<title>Website paired</title>");
      expect(html).toContain('<main data-site="paired"');
      expect(await read("/read")).toEqual({ active: true, matched: true });
      expect(await read("/result")).toEqual({
        newRequest: true,
        late: { startup: false, route: false },
      });
    }
  );
});
