import { expect, test } from "bun:test";
import { withNextAppFixture } from "@/shared/testing/next-app-fixture.test-utils";

// The fixture supplies a verified deployment and a synthetic photo API. The
// startup and the requests run in separate bundles of one Next.js server.
const files = {
  "next.config.mjs": `
    // The shared snapshot reader uses named profiles checked by Next's typegen.
    const profiles = [
      "advertisedPricingSources", "publicContent", "availabilityTables",
      "availabilityCalendar", "availabilityReservations", "reservationRecords",
    ];
    export default {
      cacheComponents: true,
      cacheLife: Object.fromEntries(
        profiles.map(name => [name, { stale: 30, revalidate: 60, expire: 300 }])
      ),
      experimental: { externalDir: true },
    };
  `,
  "source/env.ts": `
    export const vercelHostStage: string = "preview";
    export const env = {
      VERCEL_ENV: "preview",
      VERCEL_DEPLOYMENT_ID: "fixture",
      POSTHOG_FEATURE_FLAG_OVERRIDES: undefined,
      POSTHOG_INGEST_HOST: "https://analytics.invalid",
      NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN: "",
      POSTHOG_SERVICE_NAME: "gallery",
      POSTHOG_SERVICE_NAMESPACE: "fixture",
      POSTHOG_TRACES_EXPORT: undefined,
      WORKSPACE_RUNTIME_HOST: undefined,
      WORKSPACE_SERVICE_ROLE: undefined,
      POSTHOG_LOGS_EXPORT: undefined,
      WORKSPACE_LOG_FORMAT: undefined,
      WORKSPACE_LOG_LEVEL: undefined,
    } as const;
  `,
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
  "app/runtime.d.ts": `/// <reference path="${Bun.resolveSync("@types/bun/index.d.ts", process.cwd())}" />`,
  "gallery-transport.ts": `
    import { type CloudinaryAsset, CloudinaryAssetSchema } from "@deskohub/cloudinary";
    import { Effect, Schema } from "effect";
    import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";

    let ordinaryReads = 0;
    let pairedReads = 0;
    const photo = (installed: boolean) => Schema.decodeSync(CloudinaryAssetSchema)({
      public_id: installed ? "preview-" + ++pairedReads : "ordinary-" + ++ordinaryReads,
      width: 16,
      height: 16,
      format: "webp",
      resource_type: "image",
      created_at: "2026-01-01",
      url: "http://photos.invalid",
      secure_url: "https://photos.invalid",
    });

    export const galleryBackend = Effect.sync(() => ({
      transport: "api",
      preview: currentPreviewFrontendRequest()?.record.binding,
    }));
    export const RequestCaller = { public: (_: string) => ({}) };
    type Gallery = {
      galleryImages: (input: unknown) => Effect.Effect<readonly CloudinaryAsset[]>;
    };
    export const withWorkspaceRpcClient = <R>(
      _: object, preview: unknown, request: (client: Gallery) => R
    ) => request({ galleryImages: () => Effect.sync(() => [photo(!!preview)]) });
  `,
  "app/photos/route.js": `
    import { connection } from "next/server";
    import { runWithPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
    import { getCloudinaryImages } from "@/features/gallery/backend/get-cloudinary-images.server";

    export async function GET() {
      await connection();
      const host = globalThis.installedWebsite;
      const read = async () => (await getCloudinaryImages({ tags: ["gallery"] }))[0]?.public_id;
      const preview = () => runWithPreviewFrontendRequest(host.session, new Request(host.publicOrigin), read);
      return Response.json([await read(), await preview(), await preview(), await read()]);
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
    {
      name: "installed-frontend-scope",
      mode: "production",
      files,
      paths: {
        "@/shared/rpc/workspace-backend-preview.server": [
          "./gallery-transport.ts",
        ],
        "@/shared/rpc/workspace-rpc-client.server": ["./gallery-transport.ts"],
      },
    },
    async ({ url }) => {
      const read = async (path: string) => {
        const response = await fetch(url + path, {
          signal: AbortSignal.timeout(10_000),
        });
        expect(response.status).toBe(200);
        return response.json();
      };
      // Only the ordinary website can reuse a previous gallery response.
      expect(await read("/photos")).toEqual([
        "ordinary-1",
        "preview-1",
        "preview-2",
        "ordinary-1",
      ]);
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
