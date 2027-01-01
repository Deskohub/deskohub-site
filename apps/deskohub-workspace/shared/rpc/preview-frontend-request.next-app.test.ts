import { expect, test } from "bun:test";
import { withNextAppFixture } from "@/shared/testing/next-app-fixture.test-utils";

// Startup reads a synthetic deployment record and contacts a simulated API. The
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
    import { bootWorld, recordsFor } from "@/shared/rpc/preview-frontend-bootstrap.test-utils";
    import { own } from "@/shared/rpc/preview-frontend-session.test-utils";
    import { bindingFor, previewCaller } from "@/shared/rpc/preview-frontend-startup.test-utils";
    import { CampaignUnsubscribeToken } from "@deskohub/workspace-rpc";
    import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
    import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
    import { createPreviewFrontendHost } from "@/shared/rpc/preview-frontend-host.server";

    export function boot() {
      const records = recordsFor(bindingFor(own));
      const world = bootWorld(own, records);
      const waiting = Promise.withResolvers();
      const reading = Promise.withResolvers();
      const published = Promise.withResolvers();
      let reads = 0;
      let entered = 0;
      const locations = new Set();
      const host = createPreviewFrontendHost(world.input, {
        ...world.dependencies,
        requestRecord: async (url, init) => {
          reads++;
          if (reads === 1) return new Response(null, { status: 404 });
          reading.resolve();
          await published.promise;
          return records.requestRecord(url, init);
        }
      });
      const publicOrigin = new URL(world.probe().url).origin;
      const counts = () => ({ reads, entered, sent: world.envelopes.map(({ method }) => method) });
      globalThis.installedWebsite = {
        publicOrigin, counts,
        current: currentPreviewFrontendRequest,
        settled: Promise.withResolvers(),
        run(request, use) {
          locations.add(new URL(request.url).pathname);
          if (locations.has("/") && locations.has("/read")) waiting.resolve();
          return host.run(request, () => {
            entered++;
            return use();
          });
        },
        async publish() {
          await Promise.all([waiting.promise, reading.promise]);
          const before = counts();
          published.resolve();
          return before;
        },
        async probe() {
          const request = world.probe();
          return this.run(request, async () => {
            const active = currentPreviewFrontendRequest();
            return active.record.session.probe(request);
          }).catch((error) => {
            if (error?._tag !== "PreviewBackendUnavailable") throw error;
            return new Response(null, { status: 503, headers: { "cache-control": "no-store" } });
          });
        },
        async unsubscribe() {
          const active = currentPreviewFrontendRequest();
          if (!active?.isActive()) throw Error("missing scope");
          const token = "local-unsubscribe";
          return runWorkspaceEffect("test.previewAction")(
            active.record.session.withClient(previewCaller, (client) =>
              client.unsubscribeOneClick({ token: CampaignUnsubscribeToken.make(token) })
            )
          );
        },
        saved: () => world.api.unsubscribed.length,
        async close() {
          await host.close();
          await world.dispose();
        }
      };
    }
  `,
  "app/fixture/[operation]/route.js": `
    import { connection } from "next/server";
    export async function GET(_, { params }) {
      await connection();
      const site = globalThis.installedWebsite;
      switch ((await params).operation) {
        case "counts": return Response.json(site.counts());
        case "probe": return site.probe();
        case "publish": return Response.json(await site.publish());
        case "saved": return Response.json(site.saved());
        case "close": await site.close(); return Response.json(site.counts());
        default: return new Response(null, { status: 404 });
      }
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
      currentPreviewFrontendRequest,
    } from "@/shared/rpc/preview-frontend-request-scope.server";

    import { redirect } from "next/navigation";

    async function unsubscribe() {
      "use server";
      const site = globalThis.installedWebsite;
      const request = new Request(site.publicOrigin, { method: "POST" });
      return site.run(request, async () => {
        await site.unsubscribe();
        redirect("/saved");
      });
    }

    async function read() {
      await connection();
      const host = globalThis.installedWebsite;
      const request = new Request(host.publicOrigin);
      return host.run(request, async () => {
        const caller = currentPreviewFrontendRequest();
        if (!caller?.isActive() || caller !== host.current()) throw Error("missing scope");
        return "paired";
      });
    }
    export async function generateMetadata() {
      return { title: "Website " + await read() };
    }
    export default async function Page() {
      return <main data-site={await read()}>
        <form action={unsubscribe}><button type="submit">Unsubscribe</button></form>
      </main>;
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
    import { getCloudinaryImages } from "@/features/gallery/backend/get-cloudinary-images.server";

    export async function GET() {
      await connection();
      const host = globalThis.installedWebsite;
      const read = async () => (await getCloudinaryImages({ tags: ["gallery"] }))[0]?.public_id;
      const preview = () => host.run(new Request(host.publicOrigin), read);
      return Response.json([await read(), await preview(), await preview(), await read()]);
    }
  `,
  "app/read/route.js": `
    import { after, connection } from "next/server";
    import {
      currentPreviewFrontendRequest,
    } from "@/shared/rpc/preview-frontend-request-scope.server";

    export async function GET() {
      await connection();
      const host = globalThis.installedWebsite;
      if (!host) return Response.json({ problem: "startup" });
      const request = new Request(host.publicOrigin + "/read");
      return host.run(request, async () => {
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
          matched: caller?.record.session === startup?.record.session && caller === startup,
        });
      });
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
      const probe = async () => {
        const response = await fetch(url + "/fixture/probe", {
          signal: AbortSignal.timeout(10_000),
        });
        expect(response.headers.get("cache-control")).toContain("no-store");
        await response.body?.cancel();
        return response.status;
      };
      // The server can become ready before the deployment record exists.
      expect(await read("/fixture/counts")).toEqual({
        reads: 0,
        entered: 0,
        sent: [],
      });
      expect(await probe()).toBe(503);
      expect(await read("/fixture/counts")).toEqual({
        reads: 1,
        entered: 0,
        sent: [],
      });
      // Hold the next read until the page and route have both requested it.
      const [page, route, pending] = await Promise.all([
        fetch(url, { signal: AbortSignal.timeout(10_000) }),
        read("/read"),
        read("/fixture/publish"),
      ]);
      expect(pending).toEqual({ reads: 2, entered: 0, sent: [] });
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain("<title>Website paired</title>");
      expect(html).toContain('<main data-site="paired"');
      expect(route).toEqual({ active: true, matched: true });
      expect(await read("/result")).toEqual({
        newRequest: true,
        late: { startup: false, route: false },
      });
      expect(await probe()).toBe(200);
      expect(await read("/fixture/counts")).toMatchObject({
        reads: 2,
        sent: ["GET"],
      });
      // Only the ordinary website can reuse a previous gallery response.
      expect(await read("/photos")).toEqual([
        "ordinary-1",
        "preview-1",
        "preview-2",
        "ordinary-1",
      ]);
      // Submit the rendered form with JavaScript disabled. Use Next's own
      // hidden fields so the request goes through the generated Server Action.
      const fields = new FormData();
      await new HTMLRewriter()
        .on('form input[type="hidden"][name]', {
          element(element) {
            const name = element.getAttribute("name");
            if (name) fields.append(name, element.getAttribute("value") ?? "");
          },
        })
        .transform(new Response(html))
        .text();
      expect(await read("/fixture/saved")).toBe(0);
      const submitted = await fetch(url, {
        method: "POST",
        headers: { origin: new URL(url).origin },
        body: fields,
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      expect(submitted.status).toBe(303);
      expect(submitted.headers.get("location")).toBe("/saved");
      expect(await read("/fixture/saved")).toBe(1);
      const atShutdown = await read("/fixture/close");
      // The action verifies its RPC target immediately before writing.
      expect(atShutdown).toMatchObject({
        reads: 2,
        sent: ["GET", "GET", "POST"],
      });
      expect(await probe()).toBe(503);
      expect(await read("/fixture/counts")).toEqual(atShutdown);
    }
  );
});
