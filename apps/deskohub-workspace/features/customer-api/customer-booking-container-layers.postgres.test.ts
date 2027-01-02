import { StandaloneBackendHost } from "@deskohub/workspace-backend/standalone-backend-host";
import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  DotyposCloudIdSchema,
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  DotyposCustomerSchema,
  DotyposService,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { GoogleCalendarService } from "@deskohub/google-calendar";
import { decodeStandardSchema } from "@deskohub/standard-schema";
import { testEmailAddress } from "@deskohub/test-email";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import { CurrentCustomerAccount } from "@deskohub/workspace-backend/features/account/backend/current-customer-account";
import {
  type CustomerAccountSession,
  CustomerAuthentication,
} from "@deskohub/workspace-backend/features/account/backend/customer-authentication.service";
import { buildAdvertisedPrice } from "@deskohub/workspace-backend/features/checkout/backend/checkout/advertised-price";
import { CheckoutService } from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout.service";
import { PayStateAuthorNotFoundError } from "@deskohub/workspace-backend/features/checkout/backend/checkout/pay-state-author";
import { PaymentSubmitDocuments } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
import { reservationHoldCleanupTopic } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup-topic";
import { workspaceCoworkOpenSpaceTableTag } from "@deskohub/workspace-backend/features/checkout/backend/reservation/workspace-table-selection";
import { CustomerBookingContainerLayers } from "@deskohub/workspace-backend/features/customer-api/customer-booking-container-layers";
import {
  CustomerBookingCatalogLayers,
  CustomerBookingCheckoutLayers,
} from "@deskohub/workspace-backend/features/customer-api/customer-booking-request-layers";
import {
  CheckoutServicesUnavailable,
  CustomerCheckoutOperations,
} from "@deskohub/workspace-backend/features/customer-api/customer-checkout-operations.service";
import { CustomerReferralUpdates } from "@deskohub/workspace-backend/features/customer-api/customer-referral-updates";
import { OfficeReleaseGate } from "@deskohub/workspace-backend/features/office/backend/office-release-gate";
import { ReferralReleaseGate } from "@deskohub/workspace-backend/features/referrals/referral-release-gate";
import { OvernightStayReleaseGate } from "@deskohub/workspace-backend/features/reservation/backend/overnight-stay-release-gate";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { TeamTableReleaseGate } from "@deskohub/workspace-backend/features/team-table/backend/team-table-release-gate";
import { previewTaskPublication } from "@deskohub/workspace-backend/shared/backend/queue/preview-task-publication";
import { decodeTask } from "@deskohub/workspace-backend/shared/backend/queue/preview-task-publisher.test-utils";
import { collectCacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import {
  CalendarResourceConfig,
  salesCalendarIdSchema,
  workspaceLimitationsCalendarIdSchema,
} from "@deskohub/workspace-backend/shared/calendar-resource-config";
import {
  type PreviewExternalLayers,
  previewExternalProviders,
} from "@deskohub/workspace-backend/shared/preview-external-providers";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
} from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  checkoutAttemptIdSchema,
  checkoutSessionIdSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { getCoworkAdvertisedPriceReservation } from "@deskohub/workspace-domain/features/reservation/cowork-reservation.i18n";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { eq } from "drizzle-orm";
import { Cause, Effect, Exit, Layer, Option, Schema } from "effect";
import {
  accountAnalyticsConsentDecisions,
  customerAccounts,
  customerMarketingConsents,
  legalEvidenceEvents,
  paymentAttempts,
  reviewAccountHolds,
  workspaceReservations,
} from "@/db/schema";
import { testSessionProfile } from "@/features/account/backend/customer-authentication.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

const keyMaterial = (seed: string) =>
  `v1:${createHash("sha256").update(seed).digest("base64url")}`;

const nextBusinessDate = (daysAhead: number) => {
  let candidate = getWorkspaceDate(Temporal.Now.instant()).add({
    days: daysAhead,
  });
  while (
    candidate.dayOfWeek > 5 ||
    (candidate.month === 12 && candidate.day >= 24 && candidate.day <= 26) ||
    (candidate.month === 1 && candidate.day === 1)
  ) {
    candidate = candidate.add({ days: 1 });
  }
  return plainDateStringSchema.make(candidate.toString());
};

const sessionOf = (account: {
  readonly accountId: CustomerAccountId;
  readonly email: string;
}): CustomerAccountSession => ({
  accountId: account.accountId,
  email: account.email,
  deletionRequested: false,
  ...testSessionProfile,
});

const authLayer = (session: CustomerAccountSession | null) =>
  Layer.succeed(CustomerAuthentication, {
    currentUser: Effect.succeed(session),
  });

const makeBookingHost = async (
  database: WorkspacePostgresSuiteDatabase,
  options: {
    readonly prNumber: number;
    readonly customers?: readonly {
      readonly id: DotyposCustomerId;
      readonly firstName: string;
      readonly lastName: string;
      readonly email: string;
      readonly phone: string;
    }[];
    readonly omitDotypos?: boolean;
  }
) => {
  const realLock = WorkspaceDatabaseAdvisoryLock.makeLayer(
    database.databasePool
  );
  const acquiredLocks: Array<readonly [string, string]> = [];
  const advisoryLock = Layer.effect(
    WorkspaceDatabaseAdvisoryLock,
    Effect.map(WorkspaceDatabaseAdvisoryLock, (lock) =>
      WorkspaceDatabaseAdvisoryLock.of({
        withTransactionPermit: (effect) => lock.withTransactionPermit(effect),
        withLock: (key, effect) =>
          Effect.sync(() => {
            acquiredLocks.push(key);
          }).pipe(Effect.andThen(lock.withLock(key, effect))),
        withLocks: (keys, effect) =>
          Effect.sync(() => {
            acquiredLocks.push(...keys);
          }).pipe(Effect.andThen(lock.withLocks(keys, effect))),
      })
    )
  ).pipe(Layer.provide(realLock));

  const reviewAccounts = ReviewAccounts.Default.pipe(
    Layer.provide(database.layer)
  );
  const builds = { dotypos: 0, calendar: 0, calendarResources: 0 };
  const calendarQueries: string[] = [];
  const inMemoryDotypos = makeInMemoryDotypos({
    customers: (options.customers ?? []).map((customer) =>
      Schema.decodeSync(DotyposCustomerSchema)({
        _cloudId: "synthetic-cloud",
        id: customer.id,
        firstName: customer.firstName,
        lastName: customer.lastName,
        email: customer.email,
        phone: customer.phone,
        points: null,
        flags: "0",
        display: true,
        deleted: false,
      })
    ),
    tables: [
      {
        id: DotyposTableIdSchema.make("table-open-space-1"),
        _cloudId: DotyposCloudIdSchema.make("synthetic-cloud"),
        name: "Open Space 1",
        seats: "4",
        enabled: true,
        display: true,
        tags: [workspaceCoworkOpenSpaceTableTag],
      },
    ],
  });

  const baseExternal: PreviewExternalLayers = {
    checkoutPayment: "mock",
    calendarResources: Layer.effect(
      CalendarResourceConfig,
      Effect.sync(() => {
        builds.calendarResources += 1;
        return {
          workspaceLimitationsCalendarId:
            workspaceLimitationsCalendarIdSchema.make("scoped-limitations"),
          salesCalendarId: salesCalendarIdSchema.make("scoped-sales"),
        };
      })
    ),
    calendar: Layer.effect(
      GoogleCalendarService,
      Effect.sync(() => {
        builds.calendar += 1;
        return {
          listEvents: ({ calendarId }) =>
            Effect.sync(() => {
              calendarQueries.push(calendarId);
              return [];
            }),
          watchEvents: () => Effect.die("unused"),
        };
      })
    ),
  };

  const externalLayers: PreviewExternalLayers = options.omitDotypos
    ? baseExternal
    : {
        ...baseExternal,
        dotypos: Layer.effect(
          DotyposService,
          Effect.sync(() => {
            builds.dotypos += 1;
            return {
              ...inMemoryDotypos.service,
              findCustomer: (input) =>
                Effect.sync(() => {
                  const email = input.email?.trim().toLowerCase() ?? "";
                  const matched = [
                    ...inMemoryDotypos.customers.values(),
                  ].filter(
                    (customer) =>
                      (customer.email?.trim().toLowerCase() ?? "") === email
                  );
                  const [first] = matched;
                  return first && matched.length === 1
                    ? {
                        _tag: "Matched" as const,
                        customer: first,
                        matches: [first],
                      }
                    : { _tag: "NotFound" as const, matches: [] as const };
                }),
              createCustomer: (details) =>
                Effect.sync(() => {
                  const id = DotyposCustomerIdSchema.make(
                    `cust-created-${crypto.randomUUID()}`
                  );
                  const created = Schema.decodeSync(DotyposCustomerSchema)({
                    _cloudId: "synthetic-cloud",
                    id,
                    firstName: details.firstName,
                    lastName: details.lastName ?? null,
                    email: details.email ?? null,
                    phone: details.phone ?? null,
                    points: null,
                    flags: "0",
                    display: true,
                    deleted: false,
                  });
                  inMemoryDotypos.customers.set(id, created);
                  return created;
                }),
            };
          })
        ),
      };

  const publishedTasks: unknown[] = [];
  const transport: typeof globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      publishedTasks.push(await new Request(input, init).json());
      return new Response("{}", { status: 200 });
    },
    { preconnect: globalThis.fetch.preconnect }
  );

  const runtime = runtimeFor(options.prNumber, "api");
  const binding = bindingFor(runtime);
  const configLayer = configured({
    ...runtimeSettingsFor(runtime),
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PUBLIC_ORIGIN: `https://deskohub-synthetic-${options.prNumber}.vercel.app`,
    CHECKOUT_PAY_STATE_KEYS: keyMaterial(`pay-state-${options.prNumber}`),
    ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "SYNTHETIC_V1",
    ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_SYNTHETIC_V1: keyMaterial(
      `accounting-${options.prNumber}`
    ),
  });

  const requestScope = Layer.mergeAll(
    configLayer,
    previewExternalProviders({
      binding,
      role: "api",
      ...externalLayers,
    }),
    previewTaskPublication({
      binding,
      role: "api",
      access: {
        get: Effect.succeed("synthetic-access-token"),
        invalidate: () => Effect.void,
      },
      transport,
    })
  );

  const backend = Layer.mergeAll(
    database.layer,
    advisoryLock,
    reviewAccounts,
    StandaloneBackendHost.pipe(Layer.provide(requestScope))
  );

  // Build CustomerBookingContainerLayers with ONLY the host's process services:
  // no ConfigProvider, no preview providers, and no caller authentication at startup.
  const builtLayers = await Effect.runPromise(
    Effect.all({
      catalog: CustomerBookingCatalogLayers,
      checkout: CustomerBookingCheckoutLayers,
    }).pipe(
      Effect.provide(
        CustomerBookingContainerLayers.pipe(Layer.provide(backend))
      )
    )
  );

  const makeRequestServices = (session: CustomerAccountSession | null) =>
    Layer.mergeAll(
      authLayer(session),
      CustomerReferralUpdates.fromClient(undefined),
      ReferralReleaseGate.fromDecision(false),
      OfficeReleaseGate.fromDecision(false),
      OvernightStayReleaseGate.fromDecision(false),
      TeamTableReleaseGate.fromDecision(false)
    );

  return {
    builtLayers,
    requestScope,
    makeRequestServices,
    acquiredLocks,
    builds,
    calendarQueries,
    inMemoryDotypos,
    publishedTasks,
  };
};

const suiteDatabase = await createWorkspacePostgresSuiteDatabase(
  "customer_booking_container"
);

describe.skipIf(!suiteDatabase)(
  "CustomerBookingContainerLayers on disposable Postgres",
  () => {
    if (!suiteDatabase) return;
    const { db } = suiteDatabase;

    afterAll(() => suiteDatabase.close());

    test("prepares and submits a signed-in checkout over real Postgres, real advisory locks, scoped providers, analytics, invalidation and queue", async () => {
      const linkedCustomerId = DotyposCustomerIdSchema.make(
        `cust-booking-${crypto.randomUUID()}`
      );
      const account = await Effect.runPromise(
        workspaceFixtures(db).account("delivered+booking-prep", {
          email: testEmailAddress(`delivered+booking-${crypto.randomUUID()}`),
          linkedCustomer: linkedCustomerId,
        })
      );
      await Effect.runPromise(
        db.insert(accountAnalyticsConsentDecisions).values({
          accountId: account.accountId,
          decision: "grant",
          documentHash: "synthetic-privacy-v1",
          locale: "en-US",
          decidedAt: Temporal.Now.instant(),
          source: "preference",
        })
      );
      const bystander = await Effect.runPromise(
        workspaceFixtures(db).account("booking-bystander")
      );
      const futureDate = nextBusinessDate(20);
      const checkoutSessionId = checkoutSessionIdSchema.make(
        `sess-${crypto.randomUUID()}`
      );
      const checkoutAttemptId = checkoutAttemptIdSchema.make(
        `att-${crypto.randomUUID()}`
      );
      const bookingReservation = {
        kind: "cowork" as const,
        entryTier: "open-space" as const,
        coffee: false,
        date: futureDate,
        name: "Ada Lovelace",
        email: account.email,
        phone: "+420777123456",
        billing: { purpose: "personal" as const, invoice: "none" as const },
      };

      const host = await makeBookingHost(suiteDatabase, {
        prNumber: 1878,
        customers: [
          {
            id: linkedCustomerId,
            firstName: "Ada",
            lastName: "Lovelace",
            email: account.email,
            phone: "+420777123456",
          },
        ],
      });

      const accountSession = sessionOf(account);
      const { result, invalidated } = await Effect.runPromise(
        collectCacheInvalidation(
          Effect.gen(function* () {
            const advertised = yield* buildAdvertisedPrice({
              locale: "en-US",
              reservation: getCoworkAdvertisedPriceReservation({
                entryTier: "open-space",
                coffee: false,
                date: futureDate,
              }),
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  host.builtLayers.catalog.pricing,
                  host.builtLayers.catalog.sealedStateKeys,
                  OfficeReleaseGate.fromDecision(false),
                  TeamTableReleaseGate.fromDecision(false)
                ).pipe(Layer.provide(ReferralReleaseGate.fromDecision(false)))
              )
            );

            const operations = yield* CustomerCheckoutOperations.pipe(
              Effect.provide(
                host.builtLayers.checkout.operations.pipe(
                  Layer.provide(host.makeRequestServices(accountSession))
                )
              )
            );

            const prepared = yield* operations.preparePayState({
              locale: "en-US",
              checkoutSessionId,
              checkoutAttemptId,
              advertisedPriceToken: advertised.advertisedPriceToken,
              customer: "account",
              marketingConsent: true,
              marketingConsentSource: "customer_app",
              reservation: bookingReservation,
            });
            if (prepared.status !== "ready" || !("payStateToken" in prepared)) {
              return {
                prepared,
                openedState: null,
                ownerAuthorized: false,
                bystanderError: undefined,
                submitted: null,
              };
            }

            const openedState = yield* operations.readPayState(
              prepared.payStateToken
            );
            const ownerCheck = yield* Effect.exit(
              operations.requireAuthor({
                payStateToken: prepared.payStateToken,
                locale: "en-US",
                accountId: account.accountId,
              })
            );
            const bystanderCheck = yield* Effect.exit(
              operations.requireAuthor({
                payStateToken: prepared.payStateToken,
                locale: "en-US",
                accountId: bystander.accountId,
              })
            );

            const documents = yield* PaymentSubmitDocuments.pipe(
              Effect.flatMap((service) => service.forLocale("en-US")),
              Effect.provide(host.builtLayers.catalog.paymentDocuments)
            );
            const submitted = yield* CheckoutService.pipe(
              Effect.flatMap((checkout) =>
                checkout.createHostedPaymentCheckout(
                  {
                    payStateToken: prepared.payStateToken,
                    legalConsent: true,
                    earlyPerformanceConsent: true,
                    documents: {
                      termsAndConditions: documents.termsAndConditions,
                      operatingRules: documents.operatingRules,
                    },
                  },
                  "en-US"
                )
              ),
              Effect.provide(
                host.builtLayers.checkout.checkout.pipe(
                  Layer.provide(
                    Layer.merge(
                      authLayer(accountSession),
                      ReferralReleaseGate.fromDecision(false)
                    )
                  )
                )
              )
            );

            return {
              prepared,
              openedState,
              ownerAuthorized: Exit.isSuccess(ownerCheck),
              bystanderError: Exit.isFailure(bystanderCheck)
                ? Option.getOrUndefined(
                    Cause.findErrorOption(bystanderCheck.cause)
                  )
                : undefined,
              submitted,
            };
          })
        ).pipe(Effect.provide(host.requestScope))
      );

      expect(result.prepared.status).toBe("ready");
      if (result.prepared.status !== "ready") return;
      const orderId = result.prepared.orderId;
      expect(result.openedState?.orderId).toBe(orderId);
      expect(result.ownerAuthorized).toBe(true);
      expect(result.bystanderError).toBeInstanceOf(PayStateAuthorNotFoundError);
      expect(result.submitted).toMatchObject({
        status: "redirect",
        orderId,
      });

      // Verify actual PostgreSQL persistence across reservations, consent,
      // payment attempts and legal evidence.
      const [storedReservation] = await Effect.runPromise(
        db
          .select()
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, orderId))
      );
      expect(storedReservation).toMatchObject({
        id: orderId,
        authorAccountId: account.accountId,
        dotyposCustomerId: linkedCustomerId,
        reservationState: "held",
        paymentState: "pending",
      });

      const [storedConsent] = await Effect.runPromise(
        db
          .select()
          .from(customerMarketingConsents)
          .where(
            eq(customerMarketingConsents.dotyposCustomerId, linkedCustomerId)
          )
      );
      expect(storedConsent).toMatchObject({
        dotyposCustomerId: linkedCustomerId,
        grantSource: "customer_app",
        withdrawnAt: null,
      });

      const storedAttempts = await Effect.runPromise(
        db
          .select()
          .from(paymentAttempts)
          .where(eq(paymentAttempts.workspaceReservationId, orderId))
      );
      expect(storedAttempts).toHaveLength(1);
      expect(storedAttempts[0]).toMatchObject({
        workspaceReservationId: orderId,
        provider: "mock",
        state: "pending",
      });

      const storedEvidence = await Effect.runPromise(
        db
          .select()
          .from(legalEvidenceEvents)
          .where(eq(legalEvidenceEvents.workspaceReservationId, orderId))
      );
      expect(storedEvidence.length).toBeGreaterThan(0);

      // Real advisory lock, scoped Dotypos/Calendar, invalidation and queue.
      expect(
        host.acquiredLocks.some(([, key]) => key === account.accountId)
      ).toBe(true);
      expect(host.builds.dotypos).toBeGreaterThan(0);
      expect(host.calendarQueries).toContain("scoped-limitations");
      expect(host.inMemoryDotypos.reservations.size).toBe(1);
      expect(invalidated).toContain(
        workspaceCacheTag(workspaceCacheTags.reservations)
      );
      expect(invalidated).toContain(
        workspaceCacheTag(workspaceCacheTags.reservationRecords)
      );
      expect(host.publishedTasks).toHaveLength(1);
      const { task } = decodeTask(host.publishedTasks[0]);
      const cleanup = decodeStandardSchema(
        reservationHoldCleanupTopic.message,
        JSON.parse(
          Buffer.from(task.httpRequest.body, "base64").toString("utf8")
        )
      );
      expect(cleanup).toMatchObject({
        orderId,
        reservationHoldExpiresAtIso:
          storedReservation?.reservationHoldExpiresAt?.toString(),
      });
    }, 30_000);

    test("persists review-account sandbox holds in Postgres without touching Dotypos, reservations or the queue", async () => {
      const reviewAccount = await Effect.runPromise(
        workspaceFixtures(db).account("booking-review", { review: true })
      );
      const futureDate = nextBusinessDate(25);
      const host = await makeBookingHost(suiteDatabase, { prNumber: 1879 });

      const { result: prepared, invalidated } = await Effect.runPromise(
        collectCacheInvalidation(
          Effect.gen(function* () {
            const advertised = yield* buildAdvertisedPrice({
              locale: "en-US",
              reservation: getCoworkAdvertisedPriceReservation({
                entryTier: "open-space",
                coffee: false,
                date: futureDate,
              }),
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  host.builtLayers.catalog.pricing,
                  host.builtLayers.catalog.sealedStateKeys,
                  OfficeReleaseGate.fromDecision(false),
                  TeamTableReleaseGate.fromDecision(false)
                ).pipe(Layer.provide(ReferralReleaseGate.fromDecision(false)))
              )
            );

            const operations = yield* CustomerCheckoutOperations.pipe(
              Effect.provide(
                host.builtLayers.checkout.operations.pipe(
                  Layer.provide(
                    host.makeRequestServices(sessionOf(reviewAccount))
                  )
                )
              )
            );

            return yield* operations.preparePayState({
              locale: "en-US",
              checkoutSessionId: checkoutSessionIdSchema.make(
                `sess-review-${crypto.randomUUID()}`
              ),
              checkoutAttemptId: checkoutAttemptIdSchema.make(
                `att-review-${crypto.randomUUID()}`
              ),
              advertisedPriceToken: advertised.advertisedPriceToken,
              customer: "account",
              reservation: {
                kind: "cowork",
                entryTier: "open-space",
                coffee: false,
                date: futureDate,
                name: "Review Customer",
                email: reviewAccount.email,
                phone: "+420777123456",
                billing: { purpose: "personal", invoice: "none" },
              },
            });
          })
        ).pipe(Effect.provide(host.requestScope))
      );

      expect(prepared.status).toBe("ready");
      if (prepared.status !== "ready") return;
      expect("reviewSandbox" in prepared && prepared.reviewSandbox).toBe(true);

      const [storedHold] = await Effect.runPromise(
        db
          .select()
          .from(reviewAccountHolds)
          .where(eq(reviewAccountHolds.id, prepared.orderId))
      );
      expect(storedHold).toMatchObject({
        id: prepared.orderId,
        accountId: reviewAccount.accountId,
        cancelledAt: null,
      });

      const realReservations = await Effect.runPromise(
        db
          .select()
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, prepared.orderId))
      );
      expect(realReservations).toHaveLength(0);
      expect(host.inMemoryDotypos.reservations.size).toBe(0);
      expect(invalidated).toEqual([]);
      expect(host.publishedTasks).toEqual([]);
    }, 30_000);

    test("keeps Dotypos lazy for account peek and office-people reads, handles signed-out sessions, and fails preparation cleanly when scoped Dotypos is disabled", async () => {
      const linkedCustomerId = DotyposCustomerIdSchema.make(
        `cust-lazy-${crypto.randomUUID()}`
      );
      const account = await Effect.runPromise(
        workspaceFixtures(db).account("booking-lazy", {
          linkedCustomer: linkedCustomerId,
        })
      );
      const seededReservation = await Effect.runPromise(
        workspaceFixtures(db).reservation({
          stage: { reservation: "confirmed", payment: "paid" },
          author: account.accountId,
          customer: linkedCustomerId,
        })
      );
      const futureDate = nextBusinessDate(30);
      const host = await makeBookingHost(suiteDatabase, {
        prNumber: 1880,
        omitDotypos: true,
      });

      const linkedStanding = await Effect.runPromise(
        Effect.flatMap(CurrentCustomerAccount, (current) => current.peek).pipe(
          Effect.provide(
            Layer.merge(
              host.builtLayers.catalog.entryPackQuote.pipe(
                Layer.provide(authLayer(sessionOf(account)))
              ),
              host.requestScope
            )
          )
        )
      );
      expect(linkedStanding).toMatchObject({
        kind: "linked",
        account: {
          accountId: account.accountId,
          dotyposCustomerId: linkedCustomerId,
        },
      });

      const signedOutStanding = await Effect.runPromise(
        Effect.flatMap(CurrentCustomerAccount, (current) => current.peek).pipe(
          Effect.provide(
            Layer.merge(
              host.builtLayers.catalog.entryPackQuote.pipe(
                Layer.provide(authLayer(null))
              ),
              host.requestScope
            )
          )
        )
      );
      expect(signedOutStanding).toEqual({ kind: "signed-out" });
      expect(host.builds.dotypos).toBe(0);

      const reservationPeople = await Effect.runPromise(
        Effect.gen(function* () {
          const operations = yield* CustomerCheckoutOperations.pipe(
            Effect.provide(
              host.builtLayers.checkout.operations.pipe(
                Layer.provide(host.makeRequestServices(sessionOf(account)))
              )
            )
          );
          return yield* operations.findReservationPeople(seededReservation.id);
        }).pipe(Effect.provide(host.requestScope))
      );
      expect(Option.isNone(reservationPeople)).toBe(true);
      expect(host.builds.dotypos).toBe(0);
      expect(host.builds.calendar).toBe(0);

      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const operations = yield* CustomerCheckoutOperations.pipe(
            Effect.provide(
              host.builtLayers.checkout.operations.pipe(
                Layer.provide(host.makeRequestServices(sessionOf(account)))
              )
            )
          );
          return yield* operations.preparePayState({
            locale: "en-US",
            checkoutSessionId: checkoutSessionIdSchema.make(
              `sess-disabled-${crypto.randomUUID()}`
            ),
            checkoutAttemptId: checkoutAttemptIdSchema.make(
              `att-disabled-${crypto.randomUUID()}`
            ),
            advertisedPriceToken: "unused-before-build",
            customer: "account",
            reservation: {
              kind: "cowork",
              entryTier: "open-space",
              coffee: false,
              date: futureDate,
              name: "Ada Lovelace",
              email: account.email,
              phone: "+420777123456",
              billing: { purpose: "personal", invoice: "none" },
            },
          });
        }).pipe(Effect.provide(host.requestScope))
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
        expect(error).toBeInstanceOf(CheckoutServicesUnavailable);
      }
    }, 30_000);

    test("completes an unlinked customer profile through ContainerAccountContact and links the Dotypos customer in Postgres", async () => {
      const unlinkedDb = requireTestDatabase(
        await createWorkspacePostgresSuiteDatabase("customer_booking_unlinked")
      );
      try {
        const unlinkedAccount = await Effect.runPromise(
          workspaceFixtures(unlinkedDb.db).account("booking-unlinked", {
            email: testEmailAddress(
              `delivered+unlinked-${crypto.randomUUID()}`
            ),
          })
        );
        const futureDate = nextBusinessDate(35);
        const host = await makeBookingHost(unlinkedDb, { prNumber: 1881 });

        const prepared = await Effect.runPromise(
          Effect.gen(function* () {
            const advertised = yield* buildAdvertisedPrice({
              locale: "en-US",
              reservation: getCoworkAdvertisedPriceReservation({
                entryTier: "open-space",
                coffee: false,
                date: futureDate,
              }),
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  host.builtLayers.catalog.pricing,
                  host.builtLayers.catalog.sealedStateKeys,
                  OfficeReleaseGate.fromDecision(false),
                  TeamTableReleaseGate.fromDecision(false)
                ).pipe(Layer.provide(ReferralReleaseGate.fromDecision(false)))
              )
            );

            const operations = yield* CustomerCheckoutOperations.pipe(
              Effect.provide(
                host.builtLayers.checkout.operations.pipe(
                  Layer.provide(
                    host.makeRequestServices(sessionOf(unlinkedAccount))
                  )
                )
              )
            );

            return yield* operations.preparePayState({
              locale: "en-US",
              checkoutSessionId: checkoutSessionIdSchema.make(
                `sess-unlinked-${crypto.randomUUID()}`
              ),
              checkoutAttemptId: checkoutAttemptIdSchema.make(
                `att-unlinked-${crypto.randomUUID()}`
              ),
              advertisedPriceToken: advertised.advertisedPriceToken,
              customer: "account",
              reservation: {
                kind: "cowork",
                entryTier: "open-space",
                coffee: false,
                date: futureDate,
                name: "Grace Hopper",
                email: unlinkedAccount.email,
                phone: "+420777654321",
                billing: { purpose: "personal", invoice: "none" },
              },
            });
          }).pipe(Effect.provide(host.requestScope))
        );

        expect(prepared.status).toBe("ready");
        if (prepared.status !== "ready") return;

        const [linkedRow] = await Effect.runPromise(
          unlinkedDb.db
            .select({ dotyposCustomerId: customerAccounts.dotyposCustomerId })
            .from(customerAccounts)
            .where(eq(customerAccounts.id, unlinkedAccount.accountId))
        );
        expect(linkedRow?.dotyposCustomerId).toBeTruthy();
        const createdCustomerId = linkedRow?.dotyposCustomerId;
        if (!createdCustomerId) return;

        const [storedReservation] = await Effect.runPromise(
          unlinkedDb.db
            .select()
            .from(workspaceReservations)
            .where(eq(workspaceReservations.id, prepared.orderId))
        );
        expect(storedReservation).toMatchObject({
          id: prepared.orderId,
          authorAccountId: unlinkedAccount.accountId,
          dotyposCustomerId: createdCustomerId,
          reservationState: "held",
        });
        expect(host.inMemoryDotypos.customers.has(createdCustomerId)).toBe(
          true
        );
        expect(
          host.acquiredLocks.some(
            ([, key]) => key === unlinkedAccount.accountId
          )
        ).toBe(true);
      } finally {
        await unlinkedDb.close();
      }
    }, 30_000);
  }
);
