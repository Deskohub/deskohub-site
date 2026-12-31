import { expect, mock } from "bun:test";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { testEmailAddress } from "@deskohub/test-email";
import type * as BookingBackend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import {
  previewEnvironmentSecretId,
  previewSandboxProjectNumber,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { decodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { previewDatabaseEndpoint } from "@deskohub/workspace-cloud-run/preview-generation";
import {
  type PreviewProofTarget,
  previewProofIdentity,
} from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  CustomerRequestRejected,
  CustomerSessionRequired,
} from "@deskohub/workspace-customer-api";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { toAgentToolMoney } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-money";
import {
  AccountAccessRefused,
  CampaignUnsubscribeRejected,
  CampaignUnsubscribeToken,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Predicate, Redacted } from "effect";
import { seedCampaignSend } from "@/features/email-campaigns/backend/email-campaigns.test-utils";
import { syntheticDotyposCustomerId } from "@/shared/testing/workspace-fixtures.test-utils";
import type { WorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  expectAppReservations,
  expectHiddenCheckout,
  type PreviewOpenSpaceBookingResult,
  previewBookingFutureDate,
  previewCheckoutStatus,
  readAppOpenSpaceCatalog,
  runPreviewOpenSpaceBooking,
} from "./preview-booking.postgres.test-utils";
import {
  fulfillPaidBooking,
  type InstalledCallback,
  verifyPaidBookingState,
  verifySiblingUntouched,
} from "./preview-booking-delivery.test-utils";
import {
  assertLoopbackPostgresUrl,
  deploymentOriginOf,
  type LoopbackSuiteDatabase,
  openLoopbackSuiteDatabase,
  preferences,
  type SignedInPreviewCustomer,
  seedMarketingConsent,
  signedInPreviewCustomer,
} from "./preview-booking-host.test-utils";
import { makeGoogleSigner } from "./preview-cache-receiver.test-utils";
import { createPreviewMcpAgentRegistry } from "./preview-connected-reservations.test-utils";
import {
  appAccount,
  installedPair,
} from "./preview-frontend-application.test-utils";
import { previewFrontendBootstrap } from "./preview-frontend-bootstrap";
import { bootWorld } from "./preview-frontend-bootstrap.test-utils";
import { withPreviewFrontendSession } from "./preview-frontend-request.server";
import type { PreviewFrontendSession } from "./preview-frontend-session";
import { previewCaller } from "./preview-frontend-startup.test-utils";
import { previewPublicDiscovery } from "./preview-public-discovery.test-utils";
import {
  expectApplicationCall,
  loadPreviewRoutes,
} from "./preview-routes.test-utils";

// Each operation in this journey invokes one application RPC. Check the
// observation order even for typed refusals and reads after a write.
const checkApplicationCalls = (
  session: PreviewFrontendSession,
  stages: readonly string[]
): PreviewFrontendSession => {
  // Bootstrap reads the record. The API identity is requested lazily.
  expect(stages).toEqual(["subject", "exchange"]);
  return {
    ...session,
    withClient: (caller, use, deadline) =>
      Effect.suspend(() => {
        const before = stages.length;
        return session.withClient(caller, use, deadline).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              expectApplicationCall(stages, before);
            })
          )
        );
      }),
  };
};

export const exerciseInstalledBooking = async (
  platform: "web" | "native" | "pwa",
  firstDecision: "approved" | "declined",
  backend: typeof BookingBackend
) => {
  const {
    expectForeignProvidersRefused,
    originalNormalizePostgresConnectionUrl,
    previewProviders,
    readConsentWithdrawnAt,
    readUserLocalePreference,
    seedPreviewDotyposFixture,
    loginPreviewCustomer,
  } = backend;
  const configuredDatabaseUrl = process.env.WORKSPACE_TEST_DATABASE_URL;
  if (!configuredDatabaseUrl) throw new Error("Missing test database");
  assertLoopbackPostgresUrl(
    configuredDatabaseUrl,
    "WORKSPACE_TEST_DATABASE_URL"
  );

  let firstSuite: LoopbackSuiteDatabase | undefined;
  let secondSuite: LoopbackSuiteDatabase | undefined;
  const cimdNode = { ...(await import("@better-auth/cimd/node")) };
  const firewall = { ...(await import("@vercel/firewall")) };
  const nextServer = { ...(await import("next/server")) };
  const mcpAgents = createPreviewMcpAgentRegistry();
  let toolCalls = 0;
  const checkRateLimit = async () => {
    toolCalls++;
    return { rateLimited: false };
  };
  let mockInstalled = false;
  const applications: Array<{ readonly dispose: () => Promise<void> }> = [];
  const cleanupErrors: unknown[] = [];

  try {
    firstSuite = await openLoopbackSuiteDatabase("preview_app_first");
    secondSuite = await openLoopbackSuiteDatabase("preview_app_second");
    expect(firstSuite.url === secondSuite.url).toBe(false);

    const pair = await installedPair();
    const {
      mock: sandbox,
      before,
      first,
      second,
      firstVersion,
      secondVersion,
      records,
      versions,
      bindings,
    } = pair;

    const firstBinding = decodePreviewEnvironmentBinding(bindings[0]);
    const secondBinding = decodePreviewEnvironmentBinding(bindings[1]);
    if (!firstBinding || !secondBinding) {
      throw new Error("Expected valid installed preview bindings.");
    }

    // Only the exact installed API connections lead to loopback databases.
    // The independent frontend connection can use a different credential
    // for the same writer and must never be used by the API or worker.
    const { installedDatabaseValue } = await import(
      new URL(
        "../../../../.github/actions/workspace-backend-preview/initial-database.test-utils.mjs",
        import.meta.url
      ).href
    );
    const installedWriter = (target: PreviewProofTarget) => {
      const identity = previewProofIdentity(target);
      if (!identity) throw new Error("Missing preview database identity");
      const { environment_id, resources } = identity.desired;
      const name = previewEnvironmentSecretId(environment_id, "database");
      const container = sandbox.sandbox.secrets.get(
        `projects/${previewSandboxProjectNumber}/secrets/${name}`
      );
      const url = installedDatabaseValue(
        container,
        resources.service_accounts.api
      );
      if (
        !Predicate.isString(url) ||
        previewDatabaseEndpoint(url) !== target.databaseEndpoint
      )
        throw new Error("Missing installed preview database");
      return url;
    };
    const firstSyntheticUrl = installedWriter(firstBinding.expected);
    const secondSyntheticUrl = installedWriter(secondBinding.expected);
    if (firstSyntheticUrl === secondSyntheticUrl) {
      throw new Error("Expected distinct synthetic preview writers.");
    }

    const mappedConnections = new Map<string, string>([
      [firstSyntheticUrl, firstSuite.url],
      [secondSyntheticUrl, secondSuite.url],
    ]);
    const routedUrls = new Set<string>();
    let refusedConnections = 0;

    mock.module(
      "@deskohub/workspace-backend/db/postgres-connection-url",
      () => ({
        normalizePostgresConnectionUrl: (connectionString: string) => {
          const target = mappedConnections.get(connectionString);
          if (!target) {
            refusedConnections += 1;
            throw new Error(
              "Refusing unmapped PostgreSQL URL outside the verified preview pair."
            );
          }
          routedUrls.add(connectionString);
          return target;
        },
      })
    );
    mockInstalled = true;

    const run = crypto.randomUUID().slice(0, 8);
    const firstBookingCustomerId = syntheticDotyposCustomerId(
      `preview-booking-first-${run}`
    );
    const firstBookingLocalPart = `delivered+${run}-booking-first`;
    const firstBookingContact = {
      firstName: "Synthetic",
      lastName: "Coworker",
      name: "Synthetic Coworker",
      email: testEmailAddress(firstBookingLocalPart),
      phone: "+420602123456",
    };
    const firstDotypos = seedPreviewDotyposFixture({
      cloudId: `preview-cloud-1-${run}`,
      tableId: `preview-open-1-${run}`,
      customer: {
        id: firstBookingCustomerId,
        firstName: firstBookingContact.firstName,
        lastName: firstBookingContact.lastName,
        email: firstBookingContact.email,
        phone: firstBookingContact.phone,
      },
    });
    const secondCustomerLocalPart = `preview-app-locale-second-${run}`;
    const secondDotypos = seedPreviewDotyposFixture({
      cloudId: `preview-cloud-2-${run}`,
      tableId: `preview-open-2-${run}`,
      customer: {
        id: firstBookingCustomerId,
        firstName: "Synthetic",
        lastName: "Sibling",
        email: testEmailAddress(secondCustomerLocalPart),
        phone: "+420602123457",
      },
    });

    const firstProviders = previewProviders(
      firstBinding.expected,
      firstDotypos,
      run
    );
    const secondProviders = previewProviders(
      secondBinding.expected,
      secondDotypos,
      run
    );
    await expectForeignProvidersRefused(firstProviders, secondBinding.expected);
    await expectForeignProvidersRefused(secondProviders, firstBinding.expected);

    mock.module("@better-auth/cimd/node", () => ({
      ...cimdNode,
      fetchClientMetadataResource: mcpAgents.fetchClientMetadataResource,
    }));
    mock.module("@vercel/firewall", () => ({
      ...firewall,
      checkRateLimit,
    }));
    mock.module("next/server", () => ({
      ...nextServer,
      connection: async () => {},
    }));
    const frontend = await loadPreviewRoutes();
    const { publishedApplication } = await import(
      new URL(
        "../../../deskohub-workspace-api/src/preview-application.test-utils.mjs",
        import.meta.url
      ).href
    );

    const one = await publishedApplication(
      sandbox,
      first.options,
      firstVersion,
      {
        publishTasks: true,
        external: { ...firstProviders, checkoutPayment: "mock" },
      }
    );
    applications.push(one);
    const two = await publishedApplication(
      sandbox,
      second.options,
      secondVersion,
      {
        publishTasks: true,
        external: { ...secondProviders, checkoutPayment: "mock" },
      }
    );
    applications.push(two);

    expect(one.expected.commitSha).toBe(two.expected.commitSha);
    expect(one.expected.prNumber).not.toBe(two.expected.prNumber);
    expect(one.expected.deploymentId).not.toBe(two.expected.deploymentId);
    expect(one.listener).not.toBe(two.listener);
    expect(new URL(one.listener).hostname).toBe("127.0.0.1");
    expect(new URL(two.listener).hostname).toBe("127.0.0.1");
    expect(one.frontend.binding).toEqual(bindings[0]);
    expect(two.frontend.binding).toEqual(bindings[1]);
    expect(
      Redacted.value(one.frontend.databaseUrl) ===
        Redacted.value(first.options.pooled)
    ).toBe(true);
    expect(Redacted.value(one.frontend.databaseUrl) === firstSyntheticUrl).toBe(
      false
    );
    expect(
      Redacted.value(two.frontend.databaseUrl) ===
        Redacted.value(second.options.pooled)
    ).toBe(true);
    expect(
      Redacted.value(two.frontend.databaseUrl) === secondSyntheticUrl
    ).toBe(false);

    const sharedCustomerId = syntheticDotyposCustomerId(
      `preview-app-customer-${run}`
    );
    const bystanderCustomerId = syntheticDotyposCustomerId(
      `preview-app-bystander-${run}`
    );

    const firstSendId = await seedMarketingConsent(
      firstSuite.database,
      sharedCustomerId
    );
    await seedMarketingConsent(firstSuite.database, bystanderCustomerId);
    const secondSendId = await seedMarketingConsent(
      secondSuite.database,
      sharedCustomerId
    );

    const firstCustomer = await signedInPreviewCustomer(loginPreviewCustomer, {
      sandbox,
      options: first.options,
      version: firstVersion,
      database: firstSuite.database,
      localPart: firstBookingLocalPart,
      linkedCustomer: firstBookingCustomerId,
    });
    const firstBystander = await signedInPreviewCustomer(loginPreviewCustomer, {
      sandbox,
      options: first.options,
      version: firstVersion,
      database: firstSuite.database,
      localPart: `preview-app-locale-first-bystander-${run}`,
    });
    const secondCustomer = await signedInPreviewCustomer(loginPreviewCustomer, {
      sandbox,
      options: second.options,
      version: secondVersion,
      database: secondSuite.database,
      localPart: secondCustomerLocalPart,
      linkedCustomer: firstBookingCustomerId,
    });
    const secondBystander = await signedInPreviewCustomer(
      loginPreviewCustomer,
      {
        sandbox,
        options: second.options,
        version: secondVersion,
        database: secondSuite.database,
        localPart: `preview-app-locale-second-bystander-${run}`,
      }
    );
    expect(
      new Set([
        firstCustomer.accountId,
        firstBystander.accountId,
        secondCustomer.accountId,
        secondBystander.accountId,
      ]).size
    ).toBe(4);
    for (const [database, accountId] of [
      [firstSuite.database, firstCustomer.accountId],
      [firstSuite.database, firstBystander.accountId],
      [secondSuite.database, secondCustomer.accountId],
      [secondSuite.database, secondBystander.accountId],
    ] as const) {
      expect(await readUserLocalePreference(database, accountId)).toBeNull();
    }

    type ExerciseReservations =
      | {
          readonly kind: "book-and-verify";
          readonly deploymentOrigin: string;
          readonly locale: SupportedLocale;
          readonly contact: {
            readonly name: string;
            readonly email: string;
            readonly phone: string;
          };
          readonly fulfill: (
            booking: PreviewOpenSpaceBookingResult,
            database: WorkspacePostgresSuiteDatabase,
            receiver: InstalledCallback
          ) => Promise<void>;
        }
      | {
          readonly kind: "expect-empty";
          readonly foreignOrderId: PreviewOpenSpaceBookingResult["orderId"];
          readonly expectedPrice: PreviewOpenSpaceBookingResult["expectedPrice"];
        };

    // Both discovery calls and the actual checkout must use the same
    // Prague date even when the journey crosses midnight.
    const signer = await makeGoogleSigner();
    const cache = await import("@/app/api/internal/cache-invalidations/route");
    const date = previewBookingFutureDate();
    const exercise = async (
      application: typeof one,
      sibling: typeof two,
      sendId: typeof firstSendId,
      database: WorkspacePostgresSuiteDatabase,
      customer: SignedInPreviewCustomer,
      bystander: SignedInPreviewCustomer,
      siblingCustomer: SignedInPreviewCustomer,
      locales: {
        readonly web: SupportedLocale;
        readonly native: SupportedLocale;
        readonly pwa: SupportedLocale;
        readonly rejected: SupportedLocale;
      },
      reservations: ExerciseReservations
    ) => {
      const ownOrigin = deploymentOriginOf(application);
      const siblingOrigin = deploymentOriginOf(sibling);
      expect(ownOrigin).not.toBe(siblingOrigin);
      const recipient = { sendId, dotyposCustomerId: sharedCustomerId };
      const own = await application.signUnsubscribeToken(recipient);
      // Sign exactly the recipient and send that exist here. A missing row
      // in this PR's database cannot explain the refusal.
      const foreign = await sibling.signUnsubscribeToken(recipient);
      const { sendId: operational } = await seedCampaignSend(database.db, {
        purpose: "operational",
        recipients: [
          { dotyposCustomerId: sharedCustomerId, status: "delivered" },
        ],
      });
      const serviceNotice = await application.signUnsubscribeToken({
        ...recipient,
        sendId: operational,
      });
      const world = bootWorld(
        application.expected,
        records,
        application.expected.deploymentId,
        application.frontend
      );
      try {
        world.provider.answer = (request) => application.handler(request);
        const booking = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const active = yield* previewFrontendBootstrap(world.input, {
                ...world.dependencies,
                googleIdentityKeys: signer.keys,
              }).pipe(
                Effect.provide(
                  ConfigProvider.layer(
                    ConfigProvider.fromEnvRecord({
                      VERCEL_ENV: "preview",
                      WORKSPACE_PAYMENT_PROVIDER: "mock",
                      VERCEL_AUTOMATION_BYPASS_SECRET: crypto.randomUUID(),
                    })
                  )
                )
              );
              const session = checkApplicationCalls(active, world.stages);
              const routes = frontend(active, ownOrigin, world.stages);
              const oauthDiscovery = yield* Effect.promise(routes.discovery);
              const before = toolCalls;
              const quoted = yield* previewPublicDiscovery(
                session,
                ownOrigin
              ).exerciseTools(date, routes.mcp);
              expect(toolCalls - before).toBe(3);
              const unsubscribe = (value: string) =>
                session.withClient(previewCaller, (client) =>
                  client.unsubscribeOneClick({
                    token: CampaignUnsubscribeToken.make(value),
                  })
                );
              for (const token of [foreign, serviceNotice]) {
                expect(yield* unsubscribe(token).pipe(Effect.flip)).toEqual(
                  new CampaignUnsubscribeRejected()
                );
              }
              expect(yield* unsubscribe(own)).toBe("withdrawn");
              expect(yield* unsubscribe(own)).toBe("unchanged");
              yield* Effect.promise(() =>
                routes.unsubscribe(
                  foreign,
                  application.expected.commitSha,
                  false
                )
              );
              yield* Effect.promise(() =>
                routes.unsubscribe(own, application.expected.commitSha, true)
              );

              const ownPreferences = customer.preferences(session);
              const web = customer.web(routes);
              const ownApp = customer.app(routes.app, ownOrigin);
              const bystanderPreferences = bystander.preferences(session);
              const bystanderApp = bystander.app(routes.app, ownOrigin);
              const guestApp = appAccount(routes.app, ownOrigin);
              const readReservations = (
                actor: typeof customer,
                name: string
              ) => {
                // In the recovery journey the browser is signed in to the
                // other account. Only the consenting customer's grant counts.
                const browser = actor === customer ? bystander : customer;
                const mcp =
                  firstDecision === "declined"
                    ? browser.browserMcp(routes.mcp)
                    : routes.mcp;
                return actor.connectReadOnlyMcp(
                  ownOrigin,
                  { auth: routes.auth, mcp },
                  oauthDiscovery,
                  mcpAgents.register(name)
                );
              };
              const siblingApp = siblingCustomer.app(routes.app, ownOrigin);

              const expectAccountSession = (
                result: Effect.Success<
                  ReturnType<typeof ownApp.recheckSession>
                >,
                accountId: CustomerAccountId,
                locale: SupportedLocale | null
              ) => {
                expect(result).toEqual({
                  accountId,
                  sessionUserId: accountId,
                  locale,
                });
              };

              expect(yield* ownPreferences.read()).toBeNull();
              expectAccountSession(
                yield* ownApp.recheckSession("native"),
                customer.accountId,
                null
              );

              // Exercise the same transport as the locale switcher and
              // read the page preference after changes from both apps.
              expect(yield* Effect.promise(web.read)).toBeUndefined();
              yield* Effect.promise(() => web.save(locales.web));
              expect(yield* ownPreferences.read()).toBe(locales.web);

              // Repeating the selection through RPC must be idempotent.
              expect(yield* ownPreferences.save(locales.web)).toEqual({
                result: { status: "saved" },
                invalidated: [],
              });
              expect(yield* Effect.promise(web.read)).toBe(locales.web);
              expectAccountSession(
                yield* ownApp.recheckSession("pwa"),
                customer.accountId,
                locales.web
              );

              // Native customer API write (no Origin, client header), read back across surfaces.
              expect(
                yield* ownApp.updateLocale(locales.native, {
                  contract: { kind: "native" },
                })
              ).toEqual({ locale: locales.native });
              expect(yield* Effect.promise(web.read)).toBe(locales.native);
              expectAccountSession(
                yield* ownApp.recheckSession("native"),
                customer.accountId,
                locales.native
              );

              // PWA customer API write (deployment Origin, client header), read back across surfaces.
              expect(
                yield* ownApp.updateLocale(locales.pwa, {
                  contract: { kind: "pwa", origin: ownOrigin },
                })
              ).toEqual({ locale: locales.pwa });
              expect(yield* ownPreferences.read()).toBe(locales.pwa);
              expectAccountSession(
                yield* ownApp.recheckSession("pwa"),
                customer.accountId,
                locales.pwa
              );

              // Customer API rejects missing client header, cross-site metadata, and sibling PR origin.
              for (const rejectedOptions of [
                {
                  contract: { kind: "native" },
                  clientHeader: false,
                },
                {
                  contract: { kind: "pwa", origin: ownOrigin },
                  clientHeader: false,
                },
                {
                  contract: { kind: "pwa", origin: ownOrigin },
                  secFetchSite: "cross-site",
                },
                {
                  contract: { kind: "pwa", origin: siblingOrigin },
                },
              ] as const) {
                expect(
                  yield* ownApp
                    .updateLocale(locales.rejected, rejectedOptions)
                    .pipe(Effect.flip)
                ).toEqual(new CustomerRequestRejected());
              }

              // Neither a guest nor a customer signed into the other PR
              // can see or change this preference on web RPC, customer API, or auth session recheck.
              for (const other of [
                preferences(session),
                siblingCustomer.preferences(session),
              ]) {
                expect(yield* other.read()).toBeNull();
                expect(
                  yield* other.save(locales.rejected).pipe(Effect.flip)
                ).toEqual(
                  new AccountAccessRefused({ reason: "unauthenticated" })
                );
              }
              for (const otherApp of [guestApp, siblingApp]) {
                for (const contract of [
                  { kind: "native" },
                  { kind: "pwa", origin: ownOrigin },
                ] as const) {
                  expect(
                    yield* otherApp
                      .updateLocale(locales.rejected, { contract })
                      .pipe(Effect.flip)
                  ).toEqual(new CustomerSessionRequired());
                  expect(
                    yield* otherApp.recheckSession(contract.kind)
                  ).toBeNull();
                }
              }
              // Another verified account in the same PR database stays unchanged,
              // and the active customer keeps its last accepted locale.
              expect(yield* bystanderPreferences.read()).toBeNull();
              expect(
                yield* Effect.promise(bystander.web(routes).read)
              ).toBeUndefined();
              expect(
                yield* Effect.promise(siblingCustomer.web(routes).read)
              ).toBeUndefined();
              expectAccountSession(
                yield* bystanderApp.recheckSession("pwa"),
                bystander.accountId,
                null
              );
              expect(yield* Effect.promise(web.read)).toBe(locales.pwa);
              expectAccountSession(
                yield* ownApp.recheckSession("native"),
                customer.accountId,
                locales.pwa
              );

              const catalog = yield* readAppOpenSpaceCatalog({
                date,
                locale:
                  reservations.kind === "book-and-verify"
                    ? reservations.locale
                    : "en-US",
                mcpQuoted: quoted,
                ownApp,
                signedOut: [guestApp, siblingApp],
              });

              if (reservations.kind === "expect-empty") {
                expect(world.expiry.calls).toEqual([]);
                expect(quoted).toEqual(
                  toAgentToolMoney(reservations.expectedPrice)
                );
                catalog.checkPrice(reservations.expectedPrice);
                yield* expectHiddenCheckout(
                  reservations.foreignOrderId,
                  (use) => customer.withClient(session, locales.pwa, use)
                );
                yield* expectAppReservations(reservations.foreignOrderId, {
                  signedOut: [guestApp, siblingApp],
                  empty: [ownApp, bystanderApp],
                });
                const siblingMcp = yield* readReservations(
                  customer,
                  "Synthetic Preview Sibling Reader"
                );
                const beforeReads = toolCalls;
                yield* siblingMcp.expectReservations({
                  orderId: reservations.foreignOrderId,
                  locale: "en-US",
                });
                expect(toolCalls - beforeReads).toBe(2);
                yield* siblingMcp.expectWriteToolRefused();
                expect(toolCalls - beforeReads).toBe(3);
                return undefined;
              }
              if (!application.tasks) {
                throw new Error("Expected preview task publication.");
              }
              const bookingResult = yield* runPreviewOpenSpaceBooking({
                routes,
                platform,
                firstDecision,
                signedOutApps: [guestApp, siblingApp],
                withBystanderClient: (use) =>
                  bystander.withClient(session, reservations.locale, use),
                withSiblingClient: (use) =>
                  siblingCustomer.withClient(session, reservations.locale, use),
                ownApp,
                bystanderApp,
                date,
                session,
                expected: application.expected,
                deploymentOrigin: reservations.deploymentOrigin,
                locale: reservations.locale,
                runId: run,
                contact: reservations.contact,
                withCustomerClient: (use) =>
                  customer.withClient(session, reservations.locale, use),
                advertisedPriceToken: catalog.advertisedPriceToken,
                tasks: application.tasks,
              });
              expect(bookingResult.declinedPaymentId !== undefined).toBe(
                firstDecision === "declined"
              );
              expect(quoted).toEqual(
                toAgentToolMoney(bookingResult.expectedPrice)
              );
              catalog.checkPrice(bookingResult.expectedPrice);
              const status = (
                phase: "paid_waiting_fulfillment" | "fulfilled"
              ) =>
                previewCheckoutStatus(
                  bookingResult,
                  (use) =>
                    customer.withClient(session, reservations.locale, use),
                  phase
                );
              yield* status("paid_waiting_fulfillment");
              // The webhook replay and this refresh both encounter the
              // original task name. Neither queues a second delivery.
              expect(application.tasks.duplicates).toEqual([
                bookingResult.paidTaskName,
                bookingResult.paidTaskName,
              ]);
              expect(application.tasks.submitted).toHaveLength(0);
              yield* Effect.promise(() =>
                reservations.fulfill(bookingResult, database, {
                  signer,
                  send: (request) =>
                    withPreviewFrontendSession(active, request, () =>
                      cache.POST(request)
                    ),
                })
              );
              expect(world.expiry.calls).toEqual([
                "tag:workspace-reservation-records",
              ]);
              const interval = yield* status("fulfilled");
              yield* expectHiddenCheckout(bookingResult.orderId, (use) =>
                bystander.withClient(session, reservations.locale, use)
              );
              yield* expectAppReservations(bookingResult.orderId, {
                owner: {
                  app: ownApp,
                  locale: reservations.locale,
                  price: bookingResult.expectedPrice,
                  interval,
                },
                empty: [bystanderApp],
                signedOut: [guestApp, siblingApp],
              });
              const ownerMcp = yield* readReservations(
                customer,
                "Synthetic Preview Owner Reader"
              );
              const beforeReads = toolCalls;
              const order = {
                orderId: bookingResult.orderId,
                locale: reservations.locale,
              };
              yield* ownerMcp.expectReservations({
                ...order,
                booking: {
                  expectedPrice: bookingResult.expectedPrice,
                  interval,
                },
              });
              expect(toolCalls - beforeReads).toBe(2);
              yield* ownerMcp.expectWriteToolRefused();
              expect(toolCalls - beforeReads).toBe(3);

              yield* ownerMcp.disconnect();
              const bystanderMcp = yield* readReservations(
                bystander,
                "Synthetic Preview Bystander Reader"
              );
              const beforeBystanderReads = toolCalls;
              yield* bystanderMcp.expectReservations(order);
              expect(toolCalls - beforeBystanderReads).toBe(2);
              expect(application.tasks.duplicates).toEqual([
                bookingResult.paidTaskName,
                bookingResult.paidTaskName,
              ]);
              expect(application.tasks.submitted).toHaveLength(0);
              return bookingResult;
            })
          )
        );
        return booking;
      } finally {
        await world.dispose();
      }
    };
    const firstBooking = await exercise(
      one,
      two,
      firstSendId,
      firstSuite.database,
      firstCustomer,
      firstBystander,
      secondCustomer,
      {
        web: "en-US",
        native: "de-DE",
        pwa: "vi-VN",
        rejected: "cs-CZ",
      },
      {
        kind: "book-and-verify",
        deploymentOrigin: firstBinding.deployment.origin,
        locale: "en-US",
        contact: firstBookingContact,
        fulfill: async (booking, database, receiver) => {
          const paidBookingContinuation = await verifyPaidBookingState({
            database,
            booking,
            authorAccountId: firstCustomer.accountId,
            dotyposCustomerId: firstBookingCustomerId,
            tableId: firstDotypos.tableId,
            dotypos: firstDotypos,
          });
          expect(paidBookingContinuation.paidFulfillmentTask.topic).toBe(
            "workspace-paid-fulfillment"
          );
          await fulfillPaidBooking(
            pair,
            paidBookingContinuation,
            database,
            firstBinding.deployment.origin,
            secondBinding.deployment.origin,
            firstBookingContact.email,
            receiver,
            { first: firstProviders, second: secondProviders }
          );
        },
      }
    );
    if (!firstBooking) {
      throw new Error("Expected completed open-space booking result.");
    }
    if (!two.tasks) {
      throw new Error("Expected sibling preview task queue.");
    }
    await verifySiblingUntouched({
      database: secondSuite.database,
      dotypos: secondDotypos,
      tasks: two.tasks,
    });

    const firstWithdrawnAt = await readConsentWithdrawnAt(
      firstSuite.database,
      sharedCustomerId
    );
    expect(firstWithdrawnAt).not.toBeNull();
    expect(
      await readConsentWithdrawnAt(firstSuite.database, bystanderCustomerId)
    ).toBeNull();
    expect(
      await readConsentWithdrawnAt(secondSuite.database, sharedCustomerId)
    ).toBeNull();
    expect(
      await readUserLocalePreference(
        firstSuite.database,
        firstCustomer.accountId
      )
    ).toBe("vi-VN");
    expect(
      await readUserLocalePreference(
        firstSuite.database,
        firstBystander.accountId
      )
    ).toBeNull();
    expect(
      await readUserLocalePreference(
        secondSuite.database,
        secondCustomer.accountId
      )
    ).toBeNull();
    expect(
      await readUserLocalePreference(
        secondSuite.database,
        secondBystander.accountId
      )
    ).toBeNull();

    await exercise(
      two,
      one,
      secondSendId,
      secondSuite.database,
      secondCustomer,
      secondBystander,
      firstCustomer,
      {
        web: "sk-SK",
        native: "uk-UA",
        pwa: "hi-IN",
        rejected: "cs-CZ",
      },
      {
        kind: "expect-empty",
        foreignOrderId: firstBooking.orderId,
        expectedPrice: firstBooking.expectedPrice,
      }
    );

    expect(
      await readConsentWithdrawnAt(secondSuite.database, sharedCustomerId)
    ).not.toBeNull();
    expect(
      await readConsentWithdrawnAt(firstSuite.database, sharedCustomerId)
    ).toEqual(firstWithdrawnAt);
    expect(
      await readConsentWithdrawnAt(firstSuite.database, bystanderCustomerId)
    ).toBeNull();
    expect(
      await readUserLocalePreference(
        secondSuite.database,
        secondCustomer.accountId
      )
    ).toBe("hi-IN");
    expect(
      await readUserLocalePreference(
        secondSuite.database,
        secondBystander.accountId
      )
    ).toBeNull();
    expect(
      await readUserLocalePreference(
        firstSuite.database,
        firstCustomer.accountId
      )
    ).toBe("vi-VN");
    expect(
      await readUserLocalePreference(
        firstSuite.database,
        firstBystander.accountId
      )
    ).toBeNull();

    await verifySiblingUntouched({
      database: secondSuite.database,
      dotypos: secondDotypos,
      tasks: two.tasks,
    });

    expect(records.reads).toEqual(versions);
    expect(sandbox.writes).toHaveLength(before);
    expect(refusedConnections).toBe(0);
    expect(routedUrls.size).toBe(2);
  } finally {
    for (const application of applications.reverse()) {
      try {
        await application.dispose();
      } catch (cause) {
        cleanupErrors.push(cause);
      }
    }
    mock.module("@better-auth/cimd/node", () => cimdNode);
    mock.module("@vercel/firewall", () => firewall);
    mock.module("next/server", () => nextServer);
    if (mockInstalled) {
      mock.module(
        "@deskohub/workspace-backend/db/postgres-connection-url",
        () => ({
          normalizePostgresConnectionUrl:
            originalNormalizePostgresConnectionUrl,
        })
      );
    }
    for (const suite of [secondSuite, firstSuite]) {
      if (!suite) continue;
      try {
        await suite.database.close();
      } catch (cause) {
        cleanupErrors.push(cause);
      }
    }
  }
  if (cleanupErrors.length > 0) {
    throw cleanupErrors[0];
  }
};
