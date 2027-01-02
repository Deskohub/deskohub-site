import { randomBytes } from "node:crypto";
import {
  EmailDeliveryIdSchema,
  isConsoleEmailDeliveryId,
} from "@deskohub/email";
import {
  ContainerAccountReaders,
  ContainerAuthGateway,
} from "@deskohub/workspace-backend/features/account/auth/container-auth";
import { CustomerAgentTokenAuthority } from "@deskohub/workspace-backend/features/account/backend/auth/customer-agent-authorization.service";
import { CustomerAgentClientDirectory } from "@deskohub/workspace-backend/features/account/backend/auth/customer-agent-client-directory.service";
import {
  type AgentToolView,
  AgentToolViewDocuments,
} from "@deskohub/workspace-backend/features/agent-tools/agent-tool-view";
import { AgentToolsGatewayContainer } from "@deskohub/workspace-backend/features/agent-tools/agent-tools-container";
import { AgentToolsGateway } from "@deskohub/workspace-backend/features/agent-tools/agent-tools-gateway";
import { WebMcpGatewayContainer } from "@deskohub/workspace-backend/features/agent-tools/web-mcp-container";
import { WebMcpGateway } from "@deskohub/workspace-backend/features/agent-tools/web-mcp-gateway";
import { CustomerApiGatewayContainer } from "@deskohub/workspace-backend/features/customer-api/customer-api-container";
import { CustomerApiGateway } from "@deskohub/workspace-backend/features/customer-api/customer-api-gateway";
import { PassesRpcHandlers } from "@deskohub/workspace-backend/features/passes/passes-rpc-handlers";
import {
  type CustomerPassPurchase,
  type CustomerPassPurchaseProduct,
  customerApiClientHeader,
} from "@deskohub/workspace-customer-api";
import { makeWorkspaceCustomerApiClientWithTeamTable } from "@deskohub/workspace-customer-api/client";
import { mobileAppVersionHeader } from "@deskohub/workspace-customer-api/mobile-version";
import { nativeAppOrigin } from "@deskohub/workspace-domain/features/account/native-app";
import { canonicalPromotionCodeSchema } from "@deskohub/workspace-domain/features/discounts/contracts";
import { unlimitedPassDays } from "@deskohub/workspace-domain/features/passes/pass-offer";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import {
  discountCodes,
  discountProductTargets,
  discounts,
  promotionCodes,
} from "@/db/schema";
import {
  createPreviewMcpFetch,
  previewMcpUrl,
  withPreviewMcpClient,
} from "@/shared/rpc/preview-mcp-client.test-utils";
import "@/shared/testing/workspace-test-env";
import { afterAll, expect, spyOn, test } from "bun:test";
import {
  DotyposCloudIdSchema,
  DotyposCustomerIdSchema,
  DotyposService,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { testEmailAddress } from "@deskohub/test-email";
import { CallerContextLive } from "@deskohub/workspace-backend";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import {
  RequireCustomerLive,
  WorkspaceSessionAuthority,
} from "@deskohub/workspace-backend/features/account/auth/rpc-session";
import { listPaymentSubmitDocuments } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
import { paidFulfillmentRedelivery } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/paid-fulfillment-queue-consumer";
import { paidFulfillmentTopic } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import { mockHostedPaymentPath } from "@deskohub/workspace-backend/features/checkout/backend/payment/mock-payment-provider";
import {
  authorizeMockPaymentRpc,
  decideMockPaymentRpc,
  processMockPaymentWebhookRpc,
} from "@deskohub/workspace-backend/features/checkout/mock-payment-rpc";
import { onlyReleased } from "@deskohub/workspace-backend/features/feature-flags/backend/fixed-release-switches.test-utils";
import { PassesCheckoutRpcHandlers } from "@deskohub/workspace-backend/features/passes/passes-checkout-rpc-handlers";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { WithdrawalRpcHandlers } from "@deskohub/workspace-backend/features/withdrawal/withdrawal-rpc-handlers";
import { collectQueuePublications } from "@deskohub/workspace-backend/shared/backend/queue/collected-queue-publisher";
import { previewExternalProviders } from "@deskohub/workspace-backend/shared/preview-external-providers";
import { makePreviewHarness } from "@deskohub/workspace-backend/shared/preview-external-providers.test-utils";
import {
  installedPreviewStatement,
  ordinaryHostStatement,
} from "@deskohub/workspace-backend/shared/preview-host-markers.test-utils";
import {
  bindingFor,
  observingConfig,
  runtimeFor,
  runtimeSettingsFor,
} from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { consumeWorkerPaidFulfillmentMessage } from "@deskohub/workspace-backend/workers/paid-fulfillment-triggers";
import {
  type OrderId,
  orderIdSchema,
} from "@deskohub/workspace-domain/features/order/order";
import {
  getEntryPackPayPath,
  getPassPurchaseStatusPath,
} from "@deskohub/workspace-domain/features/passes/pass-checkout";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import {
  layerCallerContextClient,
  PassesCheckoutRpcs,
  PassesRpcs,
  WithdrawalRpcs,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Logger, Option, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import { callSessionTool } from "@/features/agent-tools/webmcp/agent-tool-mcp-client";
import { fulfillPassPurchases } from "@/features/checkout/backend/payment/order-payment-handlers.service";
import type { Money } from "@/shared/money/money";
import { insertContractWithdrawal } from "@/shared/testing/contract-withdrawal-row.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

type Capability = { readonly paymentId: string; readonly token: string };
type Platform = "native" | "pwa";
type Kind = CustomerPassPurchaseProduct["kind"];
const rpcClient = RpcTest.makeClient(
  PassesCheckoutRpcs.merge(PassesRpcs, WithdrawalRpcs),
  { flatten: true }
);
const documents = {
  locale: "en-US" as const,
  termsAndConditions: { path: "/en-US/legal/terms", hash: "b".repeat(64) },
  operatingRules: { path: "/en-US/legal/rules", hash: "c".repeat(64) },
};
const terms = [documents];
const confirmation = Schema.Struct({
  category: Schema.String,
  hasText: Schema.Literal(true),
  hasHtml: Schema.Literal(true),
  sensitive: Schema.Literal(true),
});
const delivery = Schema.Struct({ id: EmailDeliveryIdSchema });
const tasksWorkerOrigin = "https://tasks-worker.example.test";
const cloudTask = Schema.Struct({
  task: Schema.Struct({
    httpRequest: Schema.Struct({
      url: Schema.String,
      body: Schema.StringFromBase64,
    }),
  }),
});
/** The worker's route for the paid-fulfillment queue. */
const consumeTask = paidFulfillmentTopic.consume(
  consumeWorkerPaidFulfillmentMessage,
  paidFulfillmentRedelivery
);
const host = async (
  database: WorkspacePostgresSuiteDatabase,
  pr: number,
  ordinaryDotypos?: string
) => {
  const customer = DotyposCustomerIdSchema.make(`pass-${pr}`);
  const account = await Effect.runPromise(
    workspaceFixtures(database.db).account(`pass-setup-${pr}`, {
      linkedCustomer: customer,
      email: testEmailAddress(`delivered+pass-buyer-${pr}`),
      name: "Synthetic Buyer",
    })
  );
  const { accountId, email } = account;
  const origin = `https://deskohub-synthetic-${pr}.vercel.app`;
  const runtime = runtimeFor(pr, "api");
  const { calendar, calendarResources } = makePreviewHarness(`pass${pr}`);
  const fixtures = makeInMemoryDotypos({
    tables: [
      {
        id: DotyposTableIdSchema.make("45"),
        _cloudId: DotyposCloudIdSchema.make("1"),
        name: "Open space",
        seats: "1",
        tags: ["cowork:open-space"],
        display: true,
        enabled: true,
      },
    ],
    customers: [
      {
        id: customer,
        _cloudId: DotyposCloudIdSchema.make(`passcloud-${pr}`),
        firstName: "Synthetic",
        lastName: "Buyer",
        email,
        phone: "+420123456789",
        points: null,
        flags: "0",
        display: true,
        deleted: false,
      },
    ],
  });
  const cookie = `__Secure-better-auth.session_token=synthetic-pass-${pr}`;
  const user = {
    id: accountId,
    email,
    emailVerified: true,
    name: "Synthetic Buyer",
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const authority = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async ({ headers }) =>
      headers.get("cookie") === cookie
        ? {
            user,
          }
        : null,
  });
  const reads = observingConfig({
    ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "SYNTHETIC_V1",
    ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_SYNTHETIC_V1: Buffer.alloc(
      32,
      (pr + 1) % 255
    ).toString("base64url"),
    CHECKOUT_PAY_STATE_KEYS: `k1:${Buffer.alloc(32, pr % 255).toString("base64url")}`,
    POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({ cowork_passes: true }),
    WORKSPACE_PUBLIC_ORIGIN: origin,
    ...(!ordinaryDotypos
      ? runtimeSettingsFor(runtime)
      : {
          WORKSPACE_DEPLOYMENT_STAGE: "preview",
          DOTYPOS_API_URL: ordinaryDotypos,
          DOTYPOS_BRANCH_ID: "1",
          DOTYPOS_CLIENT_ID: "client",
          DOTYPOS_CLIENT_SECRET: "client-secret",
          DOTYPOS_CLOUD_ID: "1",
          DOTYPOS_EMPLOYEE_ID: "3",
          DOTYPOS_REFRESH_TOKEN: "refresh-token",
          GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: "synthetic-calendar",
          GOOGLE_CALENDAR_PRIVATE_KEY: "synthetic-key",
          GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "synthetic-limitations",
          GOOGLE_CALENDAR_SALES_ID: "synthetic-sales",
          WORKSPACE_TASKS_PROJECT_ID: "synthetic-project",
          WORKSPACE_TASKS_LOCATION: "europe-west1",
          WORKSPACE_TASKS_AUDIENCE: tasksWorkerOrigin,
          WORKSPACE_TASKS_INVOKER_EMAIL: testEmailAddress("tasks-invoker"),
        }),
    BETTER_AUTH_SECRETS: `1:${randomBytes(32).toString("base64url")}`,
    RESERVATION_ACCESS_TOKEN_SECRET: randomBytes(32).toString("base64url"),
  });
  const queuedTasks: {
    readonly url: string;
    readonly message: unknown;
    readonly emailsBefore: number;
  }[] = [];
  /** The worker's run for each task the host queued. */
  const workerRuns: Promise<void>[] = [];
  /**
   * Answers Google's task queue, whose worker takes each task right away, and
   * sends any other request on its way.
   */
  const googleTasksFetch = Object.assign(
    async (...[input, init]: Parameters<typeof fetch>) => {
      const { hostname } = new URL(
        input instanceof Request ? input.url : String(input)
      );
      if (hostname === "metadata.google.internal")
        return Response.json({ access_token: "synthetic", expires_in: 3600 });
      if (hostname !== "cloudtasks.googleapis.com") return fetch(input, init);
      const { httpRequest } = Schema.decodeUnknownSync(cloudTask)(
        await new Response(init?.body).json()
      ).task;
      queuedTasks.push({
        url: httpRequest.url,
        message: JSON.parse(httpRequest.body),
        emailsBefore: confirmations.length,
      });
      workerRuns.push(takeTask(JSON.parse(httpRequest.body)));
      return Response.json({});
    },
    { preconnect: fetch.preconnect }
  );
  const confirmations: string[] = [];
  let deliveries = 0;
  let confirmationsOfDays = 0;
  const services = Layer.mergeAll(
    Logger.layer([
      Logger.make(({ message }) => {
        if (!Array.isArray(message)) return;
        const [event, detail] = message;
        if (
          event === "Console Email Provider - Sending Email" &&
          Schema.is(confirmation)(detail)
        )
          confirmations.push(detail.category);
        if (
          event === "Console Email Provider - Email sent" &&
          Schema.is(delivery)(detail) &&
          isConsoleEmailDeliveryId(detail.id)
        )
          deliveries++;
      }),
    ]),
    database.layer,
    // An ordinary host queues through its own Cloud Tasks publisher.
    ordinaryDotypos ? Layer.empty : collectQueuePublications([]),
    Layer.succeed(FetchHttpClient.Fetch, googleTasksFetch),
    WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool),
    authority,
    ReviewAccounts.Default.pipe(Layer.provide(database.layer)),
    reads.layer,
    ordinaryDotypos
      ? ordinaryHostStatement
      : installedPreviewStatement(bindingFor(runtime)),
    !ordinaryDotypos
      ? previewExternalProviders({
          role: "api",
          binding: bindingFor(runtime),
          checkoutPayment: "mock",
          calendar,
          calendarResources,
          dotypos: Layer.succeed(DotyposService, {
            ...fixtures.service,
            setReservationStatusIf: (request) =>
              fixtures.service.setReservationStatusIf(request).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    confirmationsOfDays++;
                  })
                )
              ),
          }),
        })
      : Layer.empty
  );
  const run = <A, E>(
    use: (client: Effect.Success<typeof rpcClient>) => Effect.Effect<A, E>,
    session = cookie,
    enabled = true
  ) =>
    Effect.runPromise(
      rpcClient.pipe(
        Effect.flatMap(use),
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            PassesCheckoutRpcHandlers,
            PassesRpcHandlers,
            WithdrawalRpcHandlers,
            CallerContextLive,
            RequireCustomerLive,
            enabled
              ? onlyReleased("cowork_passes", "discount_codes")
              : onlyReleased(),
            layerCallerContextClient({
              correlationId: crypto.randomUUID(),
              locale: "en-US",
              clientAddress: Option.none(),
              userAgent: Option.none(),
              cookie: session,
            })
          ).pipe(Layer.provideMerge(services))
        ),
        Effect.result
      )
    );
  const begin = (orderId: string, session = cookie, enabled = true) =>
    run(
      (rpc) =>
        rpc("PassesCheckout.beginEntryPack", {
          orderId,
          locale: "en-US",
          buyerEmail: email,
          terms,
          product: { kind: "entry-pack", tier: "open-space", size: 5 },
        }),
      session,
      enabled
    );
  const reprice = (
    orderId: string,
    displayedPriceFingerprint: string,
    productKind: Kind,
    submittedCode?: string
  ) =>
    run((rpc) =>
      rpc("PassesCheckout.reprice", {
        ...(submittedCode && { submittedCode }),
        orderId,
        productKind,
        terms,
        displayedPriceFingerprint,
      })
    );
  const unlimited = (orderId: string, buyerEmail = email) =>
    run((rpc) =>
      rpc("PassesCheckout.beginUnlimited", {
        orderId,
        locale: "en-US",
        buyerEmail,
        terms,
        selection: {
          startDate: getCurrentWorkspaceDate(Temporal.Now.instant())
            .add({ days: 3 })
            .toString(),
          tier: "open-space",
          coffee: false,
        },
      })
    );
  const purchases = async () =>
    (
      await database.pool.query(
        "select id, buyer_account_id from pass_purchases order by id"
      )
    ).rows;
  const attempts = async () =>
    (
      await database.pool.query(
        "select order_id,provider from payment_attempts"
      )
    ).rows;
  const pay = (
    orderId: string,
    displayedPriceFingerprint: string,
    provider: "mock" | "nexi" | "fallback",
    accepted: boolean,
    productKind: Kind
  ) =>
    run((rpc) =>
      rpc("PassesCheckout.pay", {
        orderId,
        productKind,
        provider,
        displayedPriceFingerprint,
        accepted,
        terms,
        ...(productKind === "unlimited" && {
          unlimitedEarlyStartAccepted: accepted,
        }),
        acceptedDocuments: accepted
          ? listPaymentSubmitDocuments(documents)
          : [],
        billing: { purpose: "personal", invoice: "none" },
      })
    );
  const status = (
    orderId: string,
    provider: "mock" | "nexi" | "fallback",
    options?: {
      readonly viewer?: "buyer" | "site";
      readonly includeRecordedWithdrawal?: true;
      readonly session?: string;
      readonly enabled?: boolean;
    }
  ) =>
    run(
      (rpc) =>
        rpc("PassesCheckout.refreshPurchaseStatus", {
          orderId,
          provider,
          viewer: options?.viewer ?? "site",
          ...(options?.includeRecordedWithdrawal && {
            includeRecordedWithdrawal: true,
          }),
        }),
      options?.session ?? cookie,
      options?.enabled ?? true
    );
  const recordWithdrawal = (
    contractId: string,
    kind: "entry-pack" | "unlimited-pass",
    amount: Money
  ) =>
    Effect.runPromise(
      insertContractWithdrawal(database.db, {
        contractId,
        kind,
        accountId,
        amount,
      })
    );
  const webPacks = () => run((rpc) => rpc("Passes.accountEntryPacks", {}));
  const webUnlimited = () =>
    run((rpc) => rpc("Passes.accountUnlimitedPasses", {}));
  const authGateway = Layer.succeed(ContainerAuthGateway, {
    publicOrigin: origin,
    isTrustedOrigin: async (proposed) =>
      proposed === origin || proposed === nativeAppOrigin,
    handler: async () => new Response(null, { status: 404 }),
  });
  const grant = crypto.randomUUID();
  const reservationOnly = crypto.randomUUID();
  const resource = previewMcpUrl(origin).href;
  const views = Layer.succeed(
    AgentToolViewDocuments,
    new Map<AgentToolView["uri"], string>()
  );
  const agent = AgentToolsGatewayContainer.pipe(
    Layer.provide(
      Layer.mergeAll(
        services,
        authGateway,
        views,
        Layer.succeed(CustomerAgentTokenAuthority, {
          resource,
          validateAccessToken: async (token) =>
            token === grant || token === reservationOnly
              ? {
                  active: true,
                  sub: accountId,
                  client_id: "https://client.example.test/metadata.json",
                  scope:
                    token === grant ? "passes:manage" : "reservations:read",
                  aud: resource,
                }
              : { active: false },
          findUser: async (id) => (id === accountId ? user : null),
        }),
        Layer.succeed(CustomerAgentClientDirectory, {
          find: () => Effect.succeedNone,
        })
      )
    )
  );
  const agentFetch = (token: string) =>
    createPreviewMcpFetch(origin, (request) =>
      Effect.runPromise(
        AgentToolsGateway.pipe(
          Effect.flatMap((gateway) => {
            if (!gateway) throw new Error("Missing agent gateway");
            request.headers.set("authorization", `Bearer ${token}`);
            return Effect.promise(() => gateway(request));
          }),
          Effect.provide(agent)
        )
      )
    );
  type PassTool = { name: string; arguments: Schema.JsonObject };
  const passTool = { name: "list_passes", arguments: { locale: "en-US" } };
  const agentPasses = (tool: PassTool = passTool) =>
    Effect.runPromise(
      withPreviewMcpClient(
        origin,
        agentFetch(grant),
        async (client, signal) => {
          const result = await client.callTool(tool, { signal });
          expect(result.isError).not.toBe(true);
          return result.structuredContent;
        }
      )
    );
  const webAgent = WebMcpGatewayContainer.pipe(
    Layer.provide(Layer.mergeAll(services, authGateway, views))
  );
  const browserTool = async (
    tool: PassTool,
    session = cookie,
    from = origin
  ) => {
    // The browser supplies the origin and cookie. Keep the real site client
    // and gateway, and limit this transport to one call on the current host.
    const send = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (input !== "/api/mcp/web" || init?.credentials !== "same-origin")
        throw new Error("Unexpected browser tool request");
      const call = new Request(new URL(input, origin), init);
      call.headers.set("origin", from);
      call.headers.set("cookie", session);
      return Effect.runPromise(
        WebMcpGateway.pipe(
          Effect.flatMap((gateway) => {
            if (!gateway) throw new Error("Missing browser MCP gateway");
            return Effect.promise(() => gateway(call));
          }),
          Effect.provide(webAgent)
        )
      );
    };
    const transport = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(send, { preconnect: globalThis.fetch.preconnect })
    );
    try {
      const reply = await Effect.runPromise(
        Effect.result(callSessionTool(tool.name, tool.arguments))
      );
      if (reply._tag === "Failure") return { status: reply.failure.status };
      if (reply.success.isError)
        throw new Error(`Browser tool refused ${tool.name}`);
      return { status: 200, content: reply.success.structuredContent };
    } finally {
      transport.mockRestore();
    }
  };
  const agentDenial = async (token: string) => {
    const send = agentFetch(token);
    const response = await send(resource, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: passTool,
      }),
    });
    await response.body?.cancel();
    return response.status;
  };
  const app = CustomerApiGatewayContainer.pipe(
    Layer.provide(
      Layer.mergeAll(
        services,
        authGateway,
        Layer.succeed(
          ContainerAccountReaders,
          ContainerAccountReaders.fromAuthority(
            { listPasskeys: async () => [], getOAuthConsents: async () => [] },
            { find: () => Effect.succeedNone }
          )
        )
      )
    )
  );
  type AppClient = Effect.Success<
    ReturnType<typeof makeWorkspaceCustomerApiClientWithTeamTable>
  >;
  const appCall = <A, E>(
    platform: Platform,
    use: (passes: AppClient["passes"]) => Effect.Effect<A, E>,
    session = cookie
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const gateway = yield* CustomerApiGateway;
        if (!gateway) throw new Error("Missing customer gateway");
        const transport = HttpClient.make((request) =>
          Effect.gen(function* () {
            const web = yield* HttpClientRequest.toWeb(request);
            expect(new URL(web.url).origin).toBe(origin);
            expect(web.headers.get(customerApiClientHeader.name)).toBe(
              customerApiClientHeader.value
            );
            web.headers.set("cookie", session);
            if (platform === "native")
              web.headers.set(mobileAppVersionHeader, "1/1");
            else {
              web.headers.set("sec-fetch-site", "same-origin");
              web.headers.set("origin", origin);
            }
            const response = yield* Effect.promise(() => gateway(web));
            return HttpClientResponse.fromWeb(request, response);
          }).pipe(Effect.orDie)
        );
        const api = yield* makeWorkspaceCustomerApiClientWithTeamTable({
          baseUrl: origin,
        }).pipe(Effect.provideService(HttpClient.HttpClient, transport));
        return yield* use(api.passes);
      }).pipe(Effect.provide(app), Effect.result)
    );
  const appStatus = (platform: Platform, orderId: string, session = cookie) =>
    appCall(
      platform,
      (passes) =>
        passes.getPassPurchaseStatus({
          params: { orderId },
          query: { locale: "en-US" },
        }),
      session
    );
  const appHoldings = (platform: Platform) =>
    appCall(platform, (passes) =>
      passes.listPasses({ query: { locale: "en-US" } })
    );
  const appBegin = (
    platform: Platform,
    orderId: string,
    product: CustomerPassPurchaseProduct,
    session = cookie
  ) =>
    appCall(
      platform,
      (passes) =>
        passes.beginPassPurchase({
          payload: { orderId, locale: "en-US", product },
        }),
      session
    );
  const appPay = (
    platform: Platform,
    quote: CustomerPassPurchase,
    accepted: boolean
  ) =>
    appCall(platform, (passes) =>
      passes.submitPassPurchase({
        params: { orderId: quote.orderId },
        payload: {
          productKind: quote.product.kind,
          accepted,
          acceptedDocuments: accepted
            ? quote.disclosure.documents.map(({ key, hash }) => ({ key, hash }))
            : [],
          ...(quote.disclosure.earlyStartRequest !== undefined && {
            unlimitedEarlyStartAccepted: accepted,
          }),
          displayedPriceFingerprint: quote.price.fingerprint,
          billing: { purpose: "personal", invoice: "none" },
          returnTarget: platform === "native" ? "native-app" : "web-app",
        },
      })
    );
  const authorize = (capability: Capability) =>
    Effect.runPromise(
      authorizeMockPaymentRpc(capability).pipe(Effect.provide(services))
    );
  const decide = (capability: Capability, decision: "approved" | "declined") =>
    Effect.runPromise(
      decideMockPaymentRpc({ ...capability, decision }).pipe(
        Effect.provide(services)
      )
    );
  const notify = (capability: Capability) =>
    Effect.runPromise(
      processMockPaymentWebhookRpc({
        notification: { ...capability, eventId: "preview-pass-fulfillment" },
      }).pipe(Effect.provide(services))
    );
  const addComplimentaryCode = async () => {
    const code = canonicalPromotionCodeSchema.make("PREVIEWPACK");
    const [discount] = await Effect.runPromise(
      database.db
        .insert(discounts)
        .values({
          labels: { "cs-CZ": "Testovací vstupy", "en-US": "Synthetic pack" },
          percentageBasisPoints: 10_000,
        })
        .returning({ id: discounts.id })
    );
    if (!discount) throw new Error("Missing discount");
    await Effect.runPromise(
      database.db.insert(discountProductTargets).values({
        discountId: discount.id,
        productTarget: { kind: "entry-pack" },
      })
    );
    const [promotion] = await Effect.runPromise(
      database.db
        .insert(promotionCodes)
        .values({ kind: "discount", code, enabled: true })
        .returning({ id: promotionCodes.id })
    );
    if (!promotion) throw new Error("Missing promotion");
    await Effect.runPromise(
      database.db.insert(discountCodes).values({
        promotionCodeId: promotion.id,
        discountId: discount.id,
        maxUses: 1,
        maxUsesPerCustomer: null,
      })
    );
    return code;
  };
  const readOrder = async (id: string) =>
    (
      await database.pool.query(
        `select p.state as attempt, o.payment_state, o.fulfillment_state, s.status as purchase
       from payment_attempts p join orders o on p.order_id=o.id
       join pass_purchases s on s.id=o.id where o.id=$1`,
        [id]
      )
    ).rows;
  const readPayPage = (id: string, provider?: "mock") =>
    run((rpc) =>
      rpc("PassesCheckout.readPage", {
        kind: "entry-pack",
        order: { orderId: id, step: "pay" },
        ...(provider && { provider }),
      })
    );
  /** Ends the order's payment unpaid, as an expired payment page does. */
  const expirePayment = async (id: OrderId) => {
    await database.pool.query(
      "update payment_attempts set state = 'expired', failure_code = 'synthetic_expired' where order_id = $1",
      [id]
    );
    await database.pool.query(
      "update orders set payment_state = 'expired' where id = $1",
      [id]
    );
    await database.pool.query(
      "update pass_purchases set status = 'void' where id = $1",
      [id]
    );
  };
  /** The website delivering an order the backend handed it. */
  const deliverOnWebsite = (id: OrderId) =>
    Effect.runPromise(
      fulfillPassPurchases([id]).pipe(Effect.provide(services))
    );
  /** The worker taking the order's paid-fulfillment task. */
  const deliverQueued = (id: OrderId) =>
    Effect.runPromise(
      consumeWorkerPaidFulfillmentMessage({
        _tag: "PaidOrder",
        orderId: workspaceReservationIdSchema.make(id),
      }).pipe(Effect.provide(services))
    );
  /** The worker taking a task as the queue sends it. */
  const takeTask = (payload: Schema.Json) =>
    Effect.runPromise(
      consumeTask(
        {
          payload,
          topic: paidFulfillmentTopic.topic,
          messageId: "synthetic-task",
          deliveryCount: 1,
        },
        "durable"
      ).pipe(Effect.asVoid, Effect.provide(services))
    );
  /** The email provider reporting that the pass's receipt arrived. */
  const reportReceiptArrived = (id: OrderId) =>
    database.pool.query(
      "update pass_purchases set buyer_confirmation_delivered_at = now() where id = $1",
      [id]
    );
  /** Withdraws from a bought pack on the terms its quote shows. */
  const withdrawPack = (id: OrderId) => {
    const contract = { kind: "entry-pack", id } as const;
    return run((rpc) =>
      Effect.gen(function* () {
        const quoted = yield* rpc("Withdrawals.quote", { contract });
        if (quoted.status !== "available")
          throw new Error(`Cannot withdraw: ${quoted.reason}`);
        return yield* rpc("Withdrawals.record", {
          contract,
          refundTermsKey: quoted.quote.refundTermsKey,
        });
      })
    );
  };
  const withdrawals = async () =>
    (
      await database.pool.query(
        `select id, contract_id, settled_at is not null as settled
         from contract_withdrawals`
      )
    ).rows;
  /** What a request that stopped once the payment was saved leaves behind. */
  const undeliver = (id: OrderId) =>
    database.pool.query(
      "update orders set fulfillment_state = 'not_started', fulfilled_at = null where id = $1",
      [id]
    );
  const deliveryEvidence = () => ({
    confirmations: [...confirmations],
    deliveries,
    confirmationsOfDays,
    days: [...fixtures.reservations.values()].map((row) => row.status),
  });
  return {
    workerDone: async () => {
      await Promise.all(workerRuns);
    },
    deliverOnWebsite,
    deliverQueued,
    undeliver,
    reportReceiptArrived,
    withdrawPack,
    withdrawals,
    readPayPage,
    expirePayment,
    queuedTasks,
    deliveryEvidence,
    addComplimentaryCode,
    grant,
    reservationOnly,
    browserTool,
    agentPasses,
    agentDenial,
    appHoldings,
    appPay,
    appStatus,
    appBegin,
    webPacks,
    webUnlimited,
    authorize,
    decide,
    notify,
    readOrder,
    recordWithdrawal,
    accountId,
    reads,
    begin,
    reprice,
    unlimited,
    purchases,
    cookie,
    pay,
    status,
    attempts,
    origin,
  };
};

type Host = Awaited<ReturnType<typeof host>>;
const expectHosted = (link: string, origin: string): Capability => {
  const url = new URL(link);
  expect(url.origin).toBe(origin);
  expect(url.pathname).toBe(mockHostedPaymentPath);
  const paymentId = url.searchParams.get("paymentId");
  const token = url.searchParams.get("token");
  if (!paymentId || !token) throw new Error("Missing simulated payment");
  return { paymentId, token };
};
const expectedOrder = (paid: boolean) =>
  paid
    ? {
        attempt: "paid",
        payment_state: "paid",
        fulfillment_state: "fulfilled",
        purchase: "active",
      }
    : {
        attempt: "failed",
        payment_state: "failed",
        fulfillment_state: "not_started",
        purchase: "void",
      };
const expectWebHoldings = async (
  own: Host,
  id: string,
  kind: Kind,
  paid: boolean
) => {
  if (kind === "entry-pack") {
    expect(await own.webPacks()).toMatchObject({
      _tag: "Success",
      success: {
        result: {
          held: paid ? [{ orderId: id, status: "active", entriesLeft: 5 }] : [],
          boughtForOthers: [],
        },
      },
    });
  } else {
    expect(await own.webUnlimited()).toMatchObject({
      _tag: "Success",
      success: { result: paid ? [{ orderId: id, status: "upcoming" }] : [] },
    });
  }
};
const checkAccounts = async (
  own: Host,
  other: Host,
  id: string,
  kind: Kind,
  paid: boolean
) => {
  const status = paid ? "paid" : "failed";
  expect(await own.status(id, "mock")).toMatchObject({
    _tag: "Success",
    success: { result: { status: { status } } },
  });
  await expectWebHoldings(own, id, kind, paid);
  expect(await own.agentDenial(other.grant)).toBe(401);
  expect(await own.agentDenial(own.reservationOnly)).toBe(403);
  const heldStatus = kind === "entry-pack" ? "active" : "upcoming";
  expect(await own.agentPasses()).toMatchObject({
    passes: paid ? [{ pass_id: id, kind, status: heldStatus }] : [],
  });
  for (const platform of ["native", "pwa"] as const) {
    expect(await own.appStatus(platform, id, other.cookie)).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CustomerSessionRequired" },
    });
    expect(await own.appStatus(platform, id)).toMatchObject({
      _tag: "Success",
      success: { orderId: id, productKind: kind, status },
    });
    const list = await own.appHoldings(platform);
    if (list._tag === "Failure")
      throw new Error(`Cannot read passes: ${list.failure._tag}`);
    const held = list.success.held;
    expect(held).toHaveLength(paid ? 1 : 0);
    if (paid)
      expect(held[0]).toMatchObject({ passId: id, kind, status: heldStatus });
  }
  const days = paid && kind === "unlimited" ? unlimitedPassDays : 0;
  expect(own.deliveryEvidence()).toEqual({
    confirmations: paid
      ? [
          kind === "entry-pack"
            ? "entry_pack_purchase"
            : "unlimited_pass_purchase",
        ]
      : [],
    deliveries: paid ? 1 : 0,
    confirmationsOfDays: days,
    days: Array.from({ length: days }, () => "CONFIRMED"),
  });
  // App submission uses the Dotypos timeout to set its deadline. Neither
  // surface may read ambient provider credentials or connection settings.
  expect(
    [...own.reads.observedConfigKeys].filter(
      (k) =>
        k.startsWith("NEXI_") ||
        (k.startsWith("DOTYPOS_") && k !== "DOTYPOS_API_TIMEOUT")
    )
  ).toEqual([]);
};
const complete = async (
  own: Host,
  other: Host,
  id: string,
  kind: Kind,
  link: string,
  outcome: "decline" | "return-first" | "notify-first" | Platform
) => {
  const capability = expectHosted(link, own.origin);
  expect(await own.attempts()).toEqual([{ order_id: id, provider: "mock" }]);
  expect(await own.status(id, "mock")).toMatchObject({
    _tag: "Success",
    success: { result: { status: { status: "pending" } } },
  });
  expect(await other.authorize(capability)).toBe(false);
  expect(await own.authorize(capability)).toBe(true);
  const paid = outcome !== "decline";
  const result = await own.decide(capability, paid ? "approved" : "declined");
  expect(result.returnUrl !== undefined).toBe(true);
  if (outcome === "native" || outcome === "pwa") {
    const returned = await own.appStatus(outcome, id);
    expect(returned).toMatchObject({
      _tag: "Success",
      success: { orderId: id, productKind: kind, status: "paid" },
    });
    expect(await own.readOrder(id)).toEqual([expectedOrder(true)]);
  } else if (outcome === "return-first") {
    const returned = await own.status(id, "mock");
    expect(returned).toMatchObject({
      _tag: "Success",
      success: { result: { status: { status: "paid" } } },
    });
    if (returned._tag === "Success")
      expect(returned.success.result.fulfillments ?? []).toEqual([]);
    expect(await own.readOrder(id)).toEqual([expectedOrder(true)]);
  }
  expect((await own.notify(capability)).result.result.status).toBe("accepted");
  expect((await own.notify(capability)).result.result.status).toBe("duplicate");
  expect(await own.readOrder(id)).toEqual([expectedOrder(paid)]);
  await checkAccounts(own, other, id, kind, paid);
};

const startOnWeb = async (own: Host, id: string, kind: Kind) => {
  const result =
    kind === "entry-pack" ? await own.begin(id) : await own.unlimited(id);
  if (result._tag === "Failure")
    throw new Error(`Cannot start ${result.failure._tag}`);
  const checkout = result.success.result.checkout;
  if (checkout.status !== "ready")
    throw new Error("Expected pass checkout ready");
  const price = await own.reprice(id, checkout.price.fingerprint, kind);
  if (price._tag === "Failure")
    throw new Error(`Cannot reprice ${price.failure._tag}`);
  expect(price.success.result.checkout.status).toBe("ready");
  expect(await own.purchases()).toEqual([
    { id, buyer_account_id: own.accountId },
  ]);
  const fingerprint = checkout.price.fingerprint;
  for (const wrong of ["nexi", "fallback"] as const) {
    expect(await own.pay(id, fingerprint, wrong, true, kind)).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "PassCheckoutRefused" },
    });
    expect(await own.status(id, wrong)).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "PassCheckoutRefused" },
    });
  }
  const decline = await own.pay(id, fingerprint, "mock", false, kind);
  expect(decline).toMatchObject({
    _tag: "Success",
    success: {
      result: {
        checkout: {
          status: "purchase_error",
          reason: "consent-required",
        },
      },
    },
  });
  expect(await own.attempts()).toEqual([]);
  const accepted = await own.pay(id, fingerprint, "mock", true, kind);
  if (
    accepted._tag === "Failure" ||
    accepted.success.result.checkout.status !== "hosted"
  )
    throw new Error("Expected hosted checkout");

  return accepted.success.result.checkout.redirectUrl;
};

const withPreviewPair = async (
  run: (first: Host, second: Host) => Promise<void>,
  ordinaryDotypos?: string
) => {
  const left = requireTestDatabase(
    await createWorkspacePostgresSuiteDatabase("preview_pass_host_a")
  );
  try {
    const right = requireTestDatabase(
      await createWorkspacePostgresSuiteDatabase("preview_pass_host_b")
    );
    try {
      const [a, b] = await Promise.all([
        host(left, 1878, ordinaryDotypos),
        host(right, 18780, ordinaryDotypos),
      ]);
      await run(a, b);
    } finally {
      await right.close();
    }
  } finally {
    await left.close();
  }
};
/**
 * The Dotypos the ordinary APIs' customers live in. Its client is shared by
 * the whole process, so every test uses this one server.
 */
const ordinaryDotypos = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/signin/token")
      return Response.json({ accessToken: crypto.randomUUID() });
    const match = /^\/clouds\/1\/customers\/(pass-(1878|18780))$/.exec(
      pathname
    );
    if (request.method !== "GET" || !match)
      return new Response(null, { status: 404 });
    return Response.json({
      id: match[1],
      _cloudId: "1",
      firstName: "Synthetic",
      lastName: "Buyer",
      email: testEmailAddress(`delivered+pass-buyer-${match[2]}`),
      phone: "+420123456789",
      points: null,
      flags: "0",
      display: true,
      deleted: false,
    });
  },
});
afterAll(() => ordinaryDotypos.stop(true));
const withOrdinaryPair = (run: (first: Host, second: Host) => Promise<void>) =>
  withPreviewPair(run, ordinaryDotypos.url.origin);
/** The task a paid pass is queued as before anything is delivered. */
const paidPassTask = (id: OrderId) => ({
  emailsBefore: 0,
  url: `${tasksWorkerOrigin}/api/queues/workspace/paid-fulfillment`,
  message: { orderId: id },
});
/** Begins an entry pack on an ordinary host, and returns its price. */
const beginOrdinaryPack = async (self: Host, id: OrderId) => {
  const begun = await self.begin(id);
  if (
    begun._tag === "Failure" ||
    begun.success.result.checkout.status !== "ready"
  )
    throw new Error(
      "Cannot begin ordinary purchase " +
        (begun._tag === "Failure"
          ? "refused"
          : begun.success.result.checkout.status)
    );
  return begun.success.result.checkout.price.fingerprint;
};
/** Sends a begun pack to the test payment page. */
const payOrdinaryPack = async (
  self: Host,
  id: OrderId,
  fingerprint: string
) => {
  const paid = await self.pay(id, fingerprint, "mock", true, "entry-pack");
  if (
    paid._tag === "Failure" ||
    paid.success.result.checkout.status !== "hosted"
  )
    throw new Error("Missing mock checkout");
  return expectHosted(paid.success.result.checkout.redirectUrl, self.origin);
};
const postgres = test.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL);
postgres(
  "pass checkout setup uses each installed database and session",
  () =>
    withPreviewPair(async (a, b) => {
      const id = orderIdSchema.make(crypto.randomUUID());
      for (const [self, foreign] of [
        [a, b],
        [b, a],
      ] as const) {
        expect((await self.begin(id, foreign.cookie))._tag).toBe("Failure");
        expect(await self.begin(id, self.cookie, false)).toMatchObject({
          _tag: "Success",
          success: { result: { checkout: { status: "purchase_error" } } },
        });
        expect(
          await self.unlimited(id, testEmailAddress("other-buyer"))
        ).toMatchObject({
          _tag: "Success",
          success: { result: { checkout: { status: "signed_out" } } },
        });
        expect(await self.purchases()).toEqual([]);
      }
      await Promise.all(
        (
          [
            [a, b],
            [b, a],
          ] as const
        ).map(async ([self, foreign]) => {
          const link = await startOnWeb(self, id, "entry-pack");
          await complete(
            self,
            foreign,
            id,
            "entry-pack",
            link,
            self === a ? "decline" : "notify-first"
          );
        })
      );
    }),
  45000
);
postgres(
  "Unlimited passes activate in their own preview whether the buyer or the webhook arrives first",
  () =>
    withPreviewPair(async (a, b) => {
      const id = orderIdSchema.make(crypto.randomUUID());
      await Promise.all(
        (
          [
            [a, b],
            [b, a],
          ] as const
        ).map(async ([self, foreign]) => {
          const link = await startOnWeb(self, id, "unlimited");
          await complete(
            self,
            foreign,
            id,
            "unlimited",
            link,
            self === a ? "notify-first" : "return-first"
          );
        })
      );
    }),
  45000
);

postgres(
  "native and PWA buyers can submit a pass order only with consent and in their own preview",
  () =>
    withPreviewPair(async (a, b) => {
      const id = orderIdSchema.make(crypto.randomUUID());
      await Promise.all(
        (
          [
            [a, b, "native"],
            [b, a, "pwa"],
          ] as const
        ).map(async ([self, foreign, platform]) => {
          const product: CustomerPassPurchaseProduct =
            platform === "native"
              ? { kind: "entry-pack", tier: "open-space", size: 5 }
              : {
                  kind: "unlimited",
                  selection: {
                    startDate: getCurrentWorkspaceDate(Temporal.Now.instant())
                      .add({ days: 3 })
                      .toString(),
                    tier: "open-space",
                    coffee: false,
                  },
                };
          expect(
            await self.appBegin(platform, id, product, foreign.cookie)
          ).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "CustomerSessionRequired" },
          });
          expect(await self.purchases()).toEqual([]);
          const begun = await self.appBegin(platform, id, product);
          if (begun._tag === "Failure")
            throw new Error(
              `Could not begin pass purchase: ${begun.failure._tag}`
            );
          const quote = begun.success;
          expect(quote.orderId).toBe(id);
          expect(quote.product.kind).toBe(product.kind);
          expect(await self.purchases()).toEqual([
            { id, buyer_account_id: self.accountId },
          ]);
          expect(await self.appPay(platform, quote, false)).toMatchObject({
            _tag: "Failure",
            failure: {
              _tag: "CustomerPassPurchaseRefused",
              reason: "consent-required",
            },
          });
          expect(await self.attempts()).toEqual([]);
          const payment = await self.appPay(platform, quote, true);
          if (payment._tag === "Failure" || payment.success.status !== "hosted")
            throw new Error("Expected hosted pass payment");
          await complete(
            self,
            foreign,
            id,
            product.kind,
            payment.success.redirectUrl,
            platform
          );
        })
      );
    }),
  45000
);
postgres(
  "a fully discounted pack is delivered by its own API without handing work to the browser",
  () =>
    withPreviewPair(async (own, other) => {
      const id = orderIdSchema.make(crypto.randomUUID());
      const code = await own.addComplimentaryCode();
      const begun = await own.begin(id);
      if (
        begun._tag === "Failure" ||
        begun.success.result.checkout.status !== "ready"
      )
        throw new Error("Unable to start entry pack");
      const price = await own.reprice(
        id,
        begun.success.result.checkout.price.fingerprint,
        "entry-pack",
        code
      );
      if (
        price._tag === "Failure" ||
        price.success.result.checkout.status !== "ready"
      )
        throw new Error(
          "Unable to reprice entry pack " +
            (price._tag === "Failure"
              ? "refused"
              : price.success.result.checkout.status)
        );
      const fingerprint = price.success.result.checkout.price.fingerprint;
      expect(
        await own.pay(id, fingerprint, "mock", false, "entry-pack")
      ).toMatchObject({
        _tag: "Success",
        success: {
          result: {
            checkout: { status: "purchase_error", reason: "consent-required" },
          },
        },
      });
      expect(await own.attempts()).toEqual([]);
      const payment = await own.pay(
        id,
        fingerprint,
        "mock",
        true,
        "entry-pack"
      );
      if (
        payment._tag === "Failure" ||
        payment.success.result.checkout.status !== "paid"
      )
        throw new Error(
          "No internal settlement " +
            (payment._tag === "Failure"
              ? "refused"
              : payment.success.result.checkout.status)
        );
      expect(payment.success.result.fulfillments).toEqual([]);
      expect(await own.attempts()).toEqual([
        { order_id: id, provider: "internal" },
      ]);
      expect(await own.readOrder(id)).toEqual([expectedOrder(true)]);
      await checkAccounts(own, other, id, "entry-pack", true);
      expect(await other.purchases()).toEqual([]);
      expect(await other.attempts()).toEqual([]);
    }),
  45000
);
postgres(
  "an ordinary API's worker delivers a pass on a paid return and an internal payment",
  () =>
    withOrdinaryPair(async (returning, discounted) => {
      for (const self of [returning, discounted]) {
        const id = orderIdSchema.make(crypto.randomUUID());
        let fingerprint = await beginOrdinaryPack(self, id);
        if (self === discounted) {
          const repriced = await self.reprice(
            id,
            fingerprint,
            "entry-pack",
            await self.addComplimentaryCode()
          );
          if (
            repriced._tag === "Failure" ||
            repriced.success.result.checkout.status !== "ready"
          )
            throw new Error("Cannot reprice ordinary purchase");
          fingerprint = repriced.success.result.checkout.price.fingerprint;
        }
        const paid = await self.pay(
          id,
          fingerprint,
          "mock",
          true,
          "entry-pack"
        );
        if (paid._tag === "Failure")
          throw new Error("Cannot pay for ordinary purchase");
        const checkout = paid.success.result.checkout;
        if (self === discounted) {
          expect(checkout.status).toBe("paid");
          expect(paid.success.result.fulfillments).toEqual([id]);
        } else {
          if (checkout.status !== "hosted")
            throw new Error(
              `Missing mock checkout on ordinary return ${checkout.status}`
            );
          const capability = expectHosted(checkout.redirectUrl, self.origin);
          expect(await self.authorize(capability)).toBe(true);
          await self.decide(capability, "approved");
          const returned = await self.status(id, "mock");
          expect(returned).toMatchObject({
            _tag: "Success",
            success: { result: { fulfillments: [id] } },
          });
        }
        const delivered = {
          confirmations: ["entry_pack_purchase"],
          deliveries: 1,
          confirmationsOfDays: 0,
          days: [],
        };
        // The answer came once the buyer had the receipt.
        expect(self.deliveryEvidence()).toEqual(delivered);
        await self.workerDone();
        expect(self.queuedTasks).toEqual([paidPassTask(id)]);
        expect(await self.readOrder(id)).toEqual([expectedOrder(true)]);

        // The website still acts on the order it is handed, and the queued
        // task arrives too. Neither finds anything left to do.
        await Promise.all([
          self.deliverOnWebsite(id),
          self.deliverQueued(id),
          self.deliverQueued(id),
        ]);
        expect(self.deliveryEvidence()).toEqual(delivered);

        await self.undeliver(id);
        await Promise.all([
          self.deliverQueued(id),
          self.deliverOnWebsite(id),
          self.deliverQueued(id),
        ]);
        expect(self.deliveryEvidence()).toMatchObject({ deliveries: 2 });
        expect(await self.readOrder(id)).toEqual([expectedOrder(true)]);
      }
    }),
  45000
);
postgres(
  "an ordinary API's payment page finds a payment that arrived late and delivers its pass",
  () =>
    withOrdinaryPair(async (own, other) => {
      const id = orderIdSchema.make(crypto.randomUUID());
      const fingerprint = await beginOrdinaryPack(own, id);
      const payPage = (draft: { readonly kind: string }) => ({
        _tag: "Success",
        success: { result: { kind: "entry-pack", draft } },
      });
      expect(await own.readPayPage(id, "mock")).toMatchObject(
        payPage({ kind: "ready" })
      );
      expect(await other.readPayPage(id, "mock")).toMatchObject(
        payPage({ kind: "missing" })
      );

      const capability = await payOrdinaryPack(own, id, fingerprint);
      await own.decide(capability, "approved");
      await own.expirePayment(id);
      // The host's own provider can't vouch for a test payment.
      expect(await own.readPayPage(id)).toMatchObject(
        payPage({ kind: "status" })
      );
      expect(own.deliveryEvidence()).toMatchObject({ deliveries: 0 });

      expect(await own.readPayPage(id, "mock")).toMatchObject(
        payPage({ kind: "status" })
      );
      await own.workerDone();
      expect(await own.readOrder(id)).toEqual([expectedOrder(true)]);
      expect(own.queuedTasks).toEqual([paidPassTask(id)]);
      await Promise.all([own.deliverQueued(id), own.readPayPage(id, "mock")]);
      expect(own.deliveryEvidence()).toMatchObject({
        confirmations: ["entry_pack_purchase"],
        deliveries: 1,
      });
    }),
  45000
);
postgres(
  "an ordinary API queues a withdrawal on its own task queue, and the worker settles it",
  () =>
    withOrdinaryPair(async (own) => {
      const id = orderIdSchema.make(crypto.randomUUID());
      const capability = await payOrdinaryPack(
        own,
        id,
        await beginOrdinaryPack(own, id)
      );
      await own.decide(capability, "approved");
      await own.status(id, "mock");
      await own.workerDone();

      await own.reportReceiptArrived(id);
      expect(await own.withdrawPack(id)).toMatchObject({
        _tag: "Success",
        success: { result: { status: "withdrawn", recorded: true } },
      });
      await own.workerDone();
      const [withdrawal, ...others] = await own.withdrawals();
      expect(others).toEqual([]);
      expect(withdrawal).toMatchObject({ contract_id: id, settled: true });
      expect(own.queuedTasks.slice(1)).toEqual([
        {
          ...paidPassTask(id),
          emailsBefore: 1,
          message: {
            withdrawal: { id: withdrawal.id, claimedAt: expect.any(String) },
          },
        },
      ]);
    }),
  45000
);
postgres(
  "MCP and the browser start a pass for the active account and leave payment to the buyer",
  () =>
    withPreviewPair(async (a, b) => {
      const tool = {
        name: "start_pass_purchase",
        arguments: {
          locale: "en-US",
          purchase_request_id: crypto.randomUUID(),
          product: { kind: "entry-pack", tier: "open-space", size: 5 },
        },
      };
      expect((await a.browserTool(tool, b.cookie)).status).toBe(401);
      expect((await a.browserTool(tool, a.cookie, b.origin)).status).toBe(403);
      expect(await a.purchases()).toEqual([]);
      for (const [self, foreign] of [
        [a, b],
        [b, a],
      ] as const) {
        const call = async () =>
          self === a
            ? self.agentPasses(tool)
            : (await self.browserTool(tool)).content;
        const answer = await call();
        const orders = await self.purchases();
        expect(orders).toHaveLength(1);
        expect(orders[0].buyer_account_id).toBe(self.accountId);
        const id = orderIdSchema.make(orders[0].id);
        const handoff = {
          pay_url: new URL(getEntryPackPayPath("en-US", id), self.origin).href,
        };
        expect(answer).toMatchObject(handoff);
        expect(await self.attempts()).toEqual([]);
        expect(await call()).toMatchObject(handoff);
        expect(await self.purchases()).toEqual(orders);
        const link = await startOnWeb(self, id, "entry-pack");
        expect(await call()).toMatchObject({
          status_url: new URL(
            getPassPurchaseStatusPath("en-US", id),
            self.origin
          ).href,
        });
        await complete(self, foreign, id, "entry-pack", link, "return-first");
        const list = await self.browserTool({
          name: "list_passes",
          arguments: { locale: "en-US" },
        });
        expect(list).toMatchObject({
          status: 200,
          content: { passes: [{ pass_id: id, status: "active" }] },
        });
      }
    }),
  45000
);
postgres(
  "installed site status returns an owner's recorded pass withdrawal refund even with the offer gate closed",
  () =>
    withPreviewPair(async (a, b) => {
      const id = orderIdSchema.make(crypto.randomUUID());
      const entryRefund = { value: 45_000, exponent: 2, currency: "CZK" };
      const unlimitedRefund = { value: 120_000, exponent: 2, currency: "CZK" };
      await Promise.all(
        (
          [
            [a, b, "entry-pack", "entry-pack", entryRefund],
            [b, a, "unlimited", "unlimited-pass", unlimitedRefund],
          ] as const
        ).map(async ([self, foreign, kind, contractKind, refund]) => {
          const link = await startOnWeb(self, id, kind);
          await complete(self, foreign, id, kind, link, "notify-first");
          await self.recordWithdrawal(id, contractKind, refund);

          const withWithdrawal = await self.status(id, "mock", {
            viewer: "site",
            includeRecordedWithdrawal: true,
            enabled: false,
          });
          expect(withWithdrawal).toMatchObject({
            _tag: "Success",
            success: {
              result: {
                status: { status: "paid" },
                recordedRefund: refund,
              },
            },
          });
          if (withWithdrawal._tag === "Success") {
            expect(
              Object.keys(
                withWithdrawal.success.result.recordedRefund ?? {}
              ).toSorted()
            ).toEqual(["currency", "exponent", "value"]);
          }

          const withoutOptIn = await self.status(id, "mock", {
            viewer: "site",
            enabled: false,
          });
          expect(withoutOptIn).toMatchObject({
            _tag: "Success",
            success: { result: { status: { status: "paid" } } },
          });
          if (withoutOptIn._tag === "Success") {
            expect("recordedRefund" in withoutOptIn.success.result).toBe(false);
          }

          const buyerMode = await self.status(id, "mock", {
            viewer: "buyer",
            includeRecordedWithdrawal: true,
            enabled: false,
          });
          expect(buyerMode).toMatchObject({
            _tag: "Success",
            success: { result: { status: { status: "paid" } } },
          });
          if (buyerMode._tag === "Success") {
            expect("recordedRefund" in buyerMode.success.result).toBe(false);
          }

          const foreignCaller = await self.status(id, "mock", {
            viewer: "site",
            includeRecordedWithdrawal: true,
            session: foreign.cookie,
            enabled: false,
          });
          expect(foreignCaller).toMatchObject({
            _tag: "Success",
            success: { result: { status: { status: "sign_in" } } },
          });
          if (foreignCaller._tag === "Success") {
            expect("recordedRefund" in foreignCaller.success.result).toBe(
              false
            );
          }
        })
      );
    }),
  45000
);
