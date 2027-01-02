import { expect } from "bun:test";
import {
  previewFrontendGrantProps,
  previewPublishingGrants,
  previewQueueGrantProps,
  previewQueueTopics,
  previewServiceGrantProps,
} from "@deskohub/workspace-cloud-run/preview-environment";
import {
  type PreviewProofTarget,
  previewProofIdentity,
} from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Effect } from "effect";
import {
  mockPaymentSessions,
  orders,
  paymentAttempts,
  webhookEvents,
  workspaceReservations,
} from "@/db/schema";
import type { WorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  type PreviewOpenSpaceBookingResult,
  previewBookingFutureDate,
  previewCheckoutStatus,
  readAppOpenSpaceCatalog,
  runPreviewOpenSpaceBooking,
  submitPreviewWebOffer,
} from "./preview-booking.postgres.test-utils";
import type { InstalledCustomers } from "./preview-customer-pair.test-utils";
import { appAccount } from "./preview-frontend-application.test-utils";
import { withPreviewFrontendSession } from "./preview-frontend-request.server";
import type { PreviewFrontendSession } from "./preview-frontend-session";
import { previewPublicDiscovery } from "./preview-public-discovery.test-utils";
import type { PreviewAppRoutes } from "./preview-routes.test-utils";
import { PreviewBackendUnavailable } from "./workspace-backend-preview.server";

export const { closingOptions } = await import(
  new URL(
    "../../../../packages/workspace-infrastructure/src/preview/preview-shutdown.test-utils.mjs",
    import.meta.url
  ).href
);
export const { closePreviewApi, withdrawPreviewFrontend } = await import(
  new URL(
    "../../../../packages/workspace-infrastructure/src/preview/stop-preview-admission.mjs",
    import.meta.url
  ).href
);
export const { retirePreviewQueue } = await import(
  new URL(
    "../../../../packages/workspace-infrastructure/src/preview/retire-preview-queue.mjs",
    import.meta.url
  ).href
);

const locale = "en-US";
type Installation = "first" | "second";
type QueuedTask = PreviewOpenSpaceBookingResult["paidFulfillmentTask"];
type Frontend = Parameters<
  Parameters<InstalledCustomers["withFrontend"]>[1]
>[0];

const openSpaceOn = (date: ReturnType<typeof previewBookingFutureDate>) => ({
  kind: "cowork" as const,
  entryTier: "open-space" as const,
  coffee: false,
  date,
});

/** One PR's own application and customers, and a customer of the other PR. */
const installationOf = (customers: InstalledCustomers, which: Installation) => {
  const parts =
    which === "first"
      ? {
          application: customers.one,
          customer: customers.firstCustomer,
          bystander: customers.firstBystander,
          foreign: customers.secondCustomer,
          dotypos: customers.firstDotypos,
        }
      : {
          application: customers.two,
          customer: customers.secondCustomer,
          bystander: customers.secondBystander,
          foreign: customers.firstCustomer,
          dotypos: customers.secondDotypos,
        };
  const record = parts.dotypos.customers.get(customers.firstBookingCustomerId);
  if (!record?.email || !record.phone)
    throw new Error("Missing synthetic booking contact");
  return {
    ...parts,
    contact: {
      name: `${record.firstName} ${record.lastName}`,
      email: record.email,
      phone: record.phone,
    },
  };
};

/** Read the offer on this PR's MCP server and app, with its own price token. */
export const readInstalledOffer = (
  customers: InstalledCustomers,
  which: Installation,
  { routes, session, origin }: Frontend
) =>
  Effect.gen(function* () {
    const { customer, foreign } = installationOf(customers, which);
    const date = previewBookingFutureDate();
    yield* Effect.promise(() => routes.discovery());
    const mcpQuoted = yield* previewPublicDiscovery(
      session,
      origin
    ).exerciseTools(date, routes.mcp);
    const signedOut = [
      appAccount(routes.app, origin),
      foreign.app(routes.app, origin),
    ];
    const catalog = yield* readAppOpenSpaceCatalog({
      date,
      locale,
      mcpQuoted,
      ownApp: customer.app(routes.app, origin),
      signedOut,
    });
    return { date, signedOut, ...catalog };
  });

/** Book and pay on this PR's website or app. Its fulfillment stays queued. */
export const payForOpenSpace = (
  customers: InstalledCustomers,
  which: Installation,
  platform: "web" | "native" | "pwa",
  frontend: Frontend
) =>
  Effect.gen(function* () {
    const { application, customer, bystander, foreign, contact } =
      installationOf(customers, which);
    const { routes, session, origin } = frontend;
    const offer = yield* readInstalledOffer(customers, which, frontend);
    const { tasks } = application;
    if (!tasks) throw new Error("Expected preview task publication.");
    const booking = yield* runPreviewOpenSpaceBooking({
      routes,
      platform,
      firstDecision: "approved",
      signedOutApps: offer.signedOut,
      ownApp: customer.app(routes.app, origin),
      bystanderApp: bystander.app(routes.app, origin),
      withCustomerClient: (use) => customer.withClient(session, locale, use),
      withBystanderClient: (use) => bystander.withClient(session, locale, use),
      withSiblingClient: (use) => foreign.withClient(session, locale, use),
      date: offer.date,
      session,
      expected: application.expected,
      deploymentOrigin: origin,
      locale,
      runId: customers.run,
      contact,
      advertisedPriceToken: offer.advertisedPriceToken,
      tasks,
    });
    offer.checkPrice(booking.expectedPrice);
    yield* readQueuedBooking(customers, which, session, booking);
    return { booking, offer };
  });

/** The customer still sees their paid booking waiting for its confirmation. */
export const readQueuedBooking = (
  customers: InstalledCustomers,
  which: Installation,
  session: PreviewFrontendSession,
  booking: PreviewOpenSpaceBookingResult
) =>
  previewCheckoutStatus(
    booking,
    (use) =>
      installationOf(customers, which).customer.withClient(
        session,
        locale,
        use
      ),
    "paid_waiting_fulfillment"
  );

/** Everything a checkout attempt can add to one PR's database. */
export const readBookingRecords = async (
  database: WorkspacePostgresSuiteDatabase
) => {
  const { db } = database;
  return {
    reservations: await Effect.runPromise(
      db
        .select({
          id: workspaceReservations.id,
          reservation: workspaceReservations.reservationState,
          payment: workspaceReservations.paymentState,
          fulfillment: workspaceReservations.fulfillmentState,
          attempt: workspaceReservations.activePaymentAttemptId,
        })
        .from(workspaceReservations)
    ),
    orders: await Effect.runPromise(db.select({ id: orders.id }).from(orders)),
    attempts: await Effect.runPromise(
      db
        .select({ id: paymentAttempts.id, state: paymentAttempts.state })
        .from(paymentAttempts)
    ),
    sessions: await Effect.runPromise(
      db
        .select({
          paymentId: mockPaymentSessions.paymentId,
          outcome: mockPaymentSessions.outcome,
        })
        .from(mockPaymentSessions)
    ),
    webhooks: await Effect.runPromise(
      db
        .select({ id: webhookEvents.id, state: webhookEvents.state })
        .from(webhookEvents)
    ),
  };
};

/** Try to book again on every surface of a website whose API has closed. */
export const expectBookingRefused = (
  customers: InstalledCustomers,
  booking: PreviewOpenSpaceBookingResult,
  offer: Effect.Success<ReturnType<typeof readInstalledOffer>>,
  { active, world, origin }: Frontend
) =>
  Effect.gen(function* () {
    const { customer, contact } = installationOf(customers, "first");
    const issued = world.issued();
    const sent = world.envelopes.length;
    const before = world.stages.length;
    expect(
      yield* readQueuedBooking(customers, "first", active, booking).pipe(
        Effect.flip
      )
    ).toBeInstanceOf(PreviewBackendUnavailable);
    expect(
      yield* submitPreviewWebOffer(
        {
          locale,
          contact,
          advertisedPriceToken: offer.advertisedPriceToken,
          withCustomerClient: (use) => customer.withClient(active, locale, use),
        },
        openSpaceOn(offer.date)
      ).pipe(Effect.flip)
    ).toBeInstanceOf(PreviewBackendUnavailable);

    // Both apps use the ordinary customer route on the same warm website.
    const customerRoute = yield* Effect.promise(
      () => import("@/app/api/customer/[...path]/route")
    );
    const statuses: number[] = [];
    const closedApp: PreviewAppRoutes = {
      "customer-api": async (request) => {
        const response = await withPreviewFrontendSession(active, request, () =>
          customerRoute.POST(request)
        );
        statuses.push(response.status);
        return response;
      },
      "better-auth": () =>
        Promise.reject(new Error("Unexpected session request")),
    };
    const app = customer.app(closedApp, origin);
    for (const platform of ["native", "pwa"] as const) {
      expect(
        yield* app
          .createCheckout(platform, {
            locale,
            advertisedPriceToken: offer.advertisedPriceToken,
            checkoutSessionId: crypto.randomUUID(),
            checkoutAttemptId: crypto.randomUUID(),
            selection: {
              family: "cowork",
              tier: "open-space",
              date: offer.date,
              coffee: false,
            },
            bookingFor: "self",
            contact,
            billing: { purpose: "personal", invoice: "none" },
          })
          .pipe(Effect.flip)
      ).toMatchObject({ _tag: "HttpClientError" });
    }
    expect(statuses).toEqual([503, 503]);

    // A caller that could discover tools or the CLI contract before closure
    // must not reach an ordinary backend after this deployment loses access.
    const [cli, mcp] = yield* Effect.promise(() =>
      Promise.all([
        import("@/app/api/v1/cli/[...path]/route"),
        import("@/app/api/mcp/route"),
      ])
    );
    const info = new Request(new URL("/api/v1/cli/info", origin));
    const tools = new Request(new URL("/api/mcp", origin), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    const [cliReply, mcpReply] = yield* Effect.promise(() =>
      Promise.all([
        withPreviewFrontendSession(active, info, () => cli.GET(info)),
        withPreviewFrontendSession(active, tools, () => mcp.POST(tools)),
      ])
    );
    expect(cliReply.status).toBe(503);
    expect(mcpReply.status).toBe(503);
    // The website presented the ID it already held. Cloud Run refused each
    // request before one could reach the application.
    expect(world.issued()).toBe(issued);
    expect(world.stages.slice(before)).toEqual(
      Array.from({ length: 6 }, () => "probe")
    );
    expect(world.envelopes.slice(sent).every((call) => call.authorized)).toBe(
      true
    );
  });

const resourcesOf = (target: PreviewProofTarget) => {
  const identity = previewProofIdentity(target);
  if (!identity) throw new Error("Missing preview identity");
  return identity.desired.resources;
};

/** Read one PR's admission, worker and publisher grants from the sandbox. */
export const installedGrants = (
  { livePolicies }: InstalledCustomers,
  target: PreviewProofTarget
) => {
  const resources = resourcesOf(target);
  const frontend = previewFrontendGrantProps(resources, target.deploymentId);
  const api = previewServiceGrantProps(resources, "api");
  const worker = previewServiceGrantProps(resources, "tasks-worker");
  const publishers = previewPublishingGrants.map(({ topic, account }) =>
    previewQueueGrantProps(resources, topic, account)
  );
  return {
    read: () => ({
      frontend: livePolicies.holds(frontend),
      api: livePolicies.holds(api),
      worker: livePolicies.holds(worker),
      publishers: publishers.map(livePolicies.holds),
    }),
    snapshot: () =>
      structuredClone(
        [frontend, api, worker, ...publishers].map(livePolicies.policyOf)
      ),
  };
};

/** Acknowledge the original Cloud Tasks request only after the worker succeeds. */
export const providerQueues = (
  { queues: { tasks, replays } }: InstalledCustomers,
  target: PreviewProofTarget
) => {
  const resources = resourcesOf(target);
  const names = new Set(
    previewQueueTopics.map(
      (topic) => previewQueueGrantProps(resources, topic, "api").name
    )
  );
  return {
    replays: () => replays.filter(({ queue }) => names.has(queue)),
    remove: (task: QueuedTask) => {
      const topic = previewQueueTopics.find((item) => item === task.topic);
      if (!topic || task.queue !== resources.queues[topic])
        throw new Error("Unexpected preview queue");
      const { name } = previewQueueGrantProps(resources, topic, "api");
      const waiting = tasks.get(name)?.tasks ?? [];
      const rest = waiting.filter(
        (item) => item.httpRequest !== task.httpRequest
      );
      expect(rest).toHaveLength(waiting.length - 1);
      if (rest.length > 0) tasks.set(name, { tasks: rest });
      else tasks.delete(name);
    },
    waiting: () =>
      [...names].reduce(
        (sum, name) => sum + (tasks.get(name)?.tasks.length ?? 0),
        0
      ),
  };
};
