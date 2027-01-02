import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { workspaceCacheTags } from "@deskohub/workspace-rpc/cache-tags";
import { chromium } from "@playwright/test";
import { fixtureEnvModule } from "@/shared/testing/fixture-env-module.test-utils";
import { withNextAppFixture } from "@/shared/testing/next-app-fixture.test-utils";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";

// Both order status pages' real backend reads, rendered by a production
// `next start`. Next refuses to refresh cache tags during a render, which a
// replaced `next/cache` can't show. This process is the backend that answers
// the pages, and the source that counts how often the cached value is loaded.
const chromiumAvailable = await playwrightChromiumAvailable();

const orderId = "72823c14-d2de-4a19-94ec-8b70ad590242";
const { reservations } = workspaceCacheTags;

type BackendReply = { readonly result: object; readonly invalidated: string[] };
/** No answer stands for a backend that is down. */
type BackendRead = () =>
  | BackendReply
  | undefined
  | Promise<BackendReply | undefined>;

/** Answers for the next reads, in order; later reads settle nothing. */
const nextReads: BackendRead[] = [];
let backendReads = 0;
let sourceLoads = 0;
let unchanged: BackendReply;

const source = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 60,
  fetch: async (request) => {
    if (new URL(request.url).pathname === "/source") {
      sourceLoads += 1;
      return Response.json(sourceLoads);
    }
    backendReads += 1;
    const read = nextReads.shift() ?? (() => unchanged);
    const reply = await read();
    return reply
      ? Response.json(reply)
      : new Response("Unavailable", { status: 503 });
  },
});

const files = {
  "next.config.mjs": `
process.env.VERCEL_ENV = "production";
// The review sandbox opens a database it never queries for these orders.
process.env.DATABASE_URL = "postgres://user:pass@127.0.0.1:1/test";
export default {
  cacheComponents: true,
  partialPrefetching: true,
  experimental: { externalDir: true },
  typescript: { ignoreBuildErrors: true },
};
`,
  "test-env.ts": fixtureEnvModule({
    VERCEL_ENV: "production",
    // Read as a duration when the checkout modules load.
    DOTYPOS_API_TIMEOUT: "5 seconds",
  }),
  // Delivering a paid pass needs the database and email.
  "no-delivery.ts": `
import { Effect, Layer } from "effect";
export const fulfillPassPurchases = () => Effect.void;
export const liveOrderPaymentHandlers = Layer.empty;
`,
  "closed-seating-map.ts": `
import { SeatingMapReleaseGate as Gate } from "@deskohub/workspace-backend/features/reservation/backend/seating-map-release-gate";
export const SeatingMapReleaseGate = {
  isOpen: Gate.isOpen,
  Live: Gate.fromDecision(false),
};
`,
  "app/layout.tsx": `
export default function Layout({ children }: { children: React.ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}
`,
  "app/cached-value.ts": `
import { cacheLife, cacheTag } from "next/cache";

export async function cachedValue(): Promise<number> {
  "use cache";
  cacheTag(${JSON.stringify(reservations)});
  cacheLife("days");
  return (await fetch("${source.url}source")).json();
}
`,
  "app/cached/route.ts": `
import { connection } from "next/server";
import { cachedValue } from "../cached-value";

export async function GET() {
  await connection();
  return Response.json(await cachedValue());
}
`,
  "app/status/[kind]/page.tsx": `
import { Effect } from "effect";
import { connection } from "next/server";
import { Suspense } from "react";
import { loadCheckoutStatusRemotely } from "@/features/checkout/backend/checkout/checkout-status-transport.server";
import { loadPassPurchaseStatusRemotely } from "@/features/passes/backend/pass-checkout-transport.server";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { RouteAutoRefresh } from "@/shared/components/route-auto-refresh";
import { suppliedWorkspaceRpcClient } from "@/shared/testing/workspace-rpc-client.test-utils";
import { cachedValue } from "../../cached-value";

const orderId = ${JSON.stringify(orderId)};
const read = () =>
  Effect.promise(async () =>
    (await fetch("${source.url}backend", { method: "POST" })).json()
  );
const backend = suppliedWorkspaceRpcClient({
  refreshReservationStatus: read,
  refreshPassPurchaseStatus: read,
});

const load = {
  reservation: () =>
    loadCheckoutStatusRemotely(
      {
        locale: "en-US",
        orderId,
        returnOutcome: "success",
        requestHeaders: new Headers(),
      },
      undefined
    ),
  pass: () =>
    loadPassPurchaseStatusRemotely(orderId, "site", "en-US", undefined),
};

async function Status({
  params,
  searchParams,
}: {
  params: Promise<{ kind: "reservation" | "pass" }>;
  searchParams: Promise<{ poll?: string }>;
}) {
  await connection();
  const status = await load[(await params).kind]().pipe(
    Effect.provide(backend),
    runWorkspaceEffect("fixture.status")
  );
  const { poll } = await searchParams;
  return (
    <main id="status" data-status={status.status}>
      <RouteAutoRefresh enabled={poll !== undefined} intervalMs={200} />
      {await cachedValue()}
    </main>
  );
}

export default function Page(props: React.ComponentProps<typeof Status>) {
  return <Suspense><Status {...props} /></Suspense>;
}
`,
};

const {
  promise: fixtureUrl,
  resolve: served,
  reject: notServed,
} = Promise.withResolvers<string>();
const finished = Promise.withResolvers<void>();
let fixtureClosed: Promise<void> | undefined;

beforeAll(async () => {
  fixtureClosed = withNextAppFixture(
    {
      files,
      mode: "production",
      name: "workspace-status-cache-refresh",
      paths: {
        "@/env": ["./test-env.ts"],
        "@/features/checkout/backend/payment/order-payment-handlers.service": [
          "./no-delivery.ts",
        ],
        "@/features/reservation/backend/seating-map-release-gate": [
          "./closed-seating-map.ts",
        ],
      },
    },
    async ({ exitCode, url }) => {
      served(url);
      await finished.promise;
      expect(exitCode()).toBeUndefined();
    }
  );
  fixtureClosed.catch(notServed);
  await fixtureUrl;
}, 240_000);

afterAll(async () => {
  finished.resolve();
  try {
    await fixtureClosed;
  } finally {
    source.stop(true);
  }
}, 30_000);

const readCached = async (): Promise<number> =>
  (await fetch(`${await fixtureUrl}/cached`)).json();

/** Reads until the cached value moves on from `previous`. */
const refreshedFrom = async (previous: number) => {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const value = await readCached();
    if (value !== previous) return value;
    await Bun.sleep(100);
  }
  throw new Error("The cached value never changed");
};

/** Lets any refresh left over from a view start and finish. */
const settle = async () => {
  for (let read = 0; read < 3; read += 1) {
    await Bun.sleep(200);
    await readCached();
  }
};

const pages = [
  {
    kind: "reservation",
    shown: "payment_failed",
    result: {
      authorized: true,
      status: {
        orderId,
        returnOutcome: "success",
        status: "payment_failed",
        paymentStatus: "failed",
        fulfillmentStatus: "not_started",
        kind: "table",
        summary: {
          kind: "table",
          seats: 2,
          durationMinutes: 60,
          reservedFrom: "2099-07-01T08:00:00.000Z",
          reservedUntil: "2099-07-01T09:00:00.000Z",
          price: { value: 45000, exponent: 2, currency: "CZK" },
        },
      },
      analytics: [],
    },
  },
  {
    kind: "pass",
    shown: "sign_in",
    result: { status: { status: "sign_in" }, analytics: [], fulfillments: [] },
  },
] as const;

describe.each(pages)(
  "the $kind status page in a production server",
  ({ kind, shown, result }) => {
    const answer = (...invalidated: string[]): BackendReply => ({
      result,
      invalidated,
    });
    const pageUrl = async (query = "") =>
      `${await fixtureUrl}/status/${kind}${query}`;
    const view = async () => {
      const response = await fetch(await pageUrl());
      return response.text();
    };

    const start = async () => {
      nextReads.length = 0;
      unchanged = answer();
      await settle();
      return { value: await readCached(), loads: sourceLoads };
    };

    test("refreshes the cached value once when a view settles the order", async () => {
      const before = await start();
      nextReads.push(() => answer(reservations));

      expect(await view()).toContain(`data-status="${shown}"`);
      const refreshed = await refreshedFrom(before.value);
      for (let views = 0; views < 3; views += 1) await view();
      await settle();

      expect(await readCached()).toBe(refreshed);
      expect(sourceLoads).toBe(before.loads + 1);
    });

    test("refreshes nothing on views that settle nothing", async () => {
      const before = await start();

      for (let views = 0; views < 3; views += 1) {
        expect(await view()).toContain(`data-status="${shown}"`);
      }
      await settle();

      expect(await readCached()).toBe(before.value);
      expect(sourceLoads).toBe(before.loads);
    });

    test("still refreshes when the visitor leaves before the page is ready", async () => {
      const before = await start();
      const asked = Promise.withResolvers<void>();
      const left = Promise.withResolvers<void>();
      nextReads.push(async () => {
        asked.resolve();
        await left.promise;
        return answer(reservations);
      });
      const visit = new AbortController();
      const visited = Promise.allSettled([
        fetch(await pageUrl(), { signal: visit.signal }).then((response) =>
          response.text()
        ),
      ]);
      await asked.promise;
      visit.abort();
      expect(await visited).toMatchObject([{ status: "rejected" }]);
      await Bun.sleep(200);
      left.resolve();

      await refreshedFrom(before.value);
      expect(await view()).toContain(`data-status="${shown}"`);
      await settle();
      expect(sourceLoads).toBe(before.loads + 1);
    });

    test.skipIf(!chromiumAvailable)(
      "never makes an open page reload itself, or a polling one refresh again",
      async () => {
        const before = await start();
        const browser = await chromium.launch();
        try {
          const page = await browser.newPage();
          nextReads.push(() => answer(reservations));
          let reads = backendReads;
          await page.goto(await pageUrl());
          await page.locator("#status").waitFor();
          await page.waitForTimeout(1500);
          expect(backendReads).toBe(reads + 1);
          const refreshed = await refreshedFrom(before.value);

          reads = backendReads;
          nextReads.push(() => answer(reservations));
          await page.goto(await pageUrl("?poll"));
          while (backendReads < reads + 5) await page.waitForTimeout(100);
          await refreshedFrom(refreshed);
          expect(sourceLoads).toBe(before.loads + 2);
        } finally {
          await browser.close();
        }
      }
    );
  }
);

test("a pass page whose second read fails still refreshes for its first", async () => {
  nextReads.length = 0;
  await settle();
  const before = { value: await readCached(), loads: sourceLoads };
  const reads = backendReads;
  nextReads.push(
    () => ({
      result: {
        status: { status: "sign_in" },
        analytics: [],
        fulfillments: [orderId],
      },
      invalidated: [reservations],
    }),
    () => undefined
  );

  const response = await fetch(`${await fixtureUrl}/status/pass`);
  expect(await response.text()).not.toContain("data-status");
  expect(backendReads).toBe(reads + 2);

  await refreshedFrom(before.value);
  await settle();
  expect(sourceLoads).toBe(before.loads + 1);
});
