import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, test } from "bun:test";
import { NexiContractIdSchema, NexiOrderIdSchema } from "@deskohub/nexi";
import { CallerContextLive } from "@deskohub/workspace-backend";
import { WorkspaceSessionAuthority } from "@deskohub/workspace-backend/features/account/auth/rpc-session";
import {
  cardContract,
  makeHarness,
  nexiNetworkFailure,
  seedEnrollment,
  verificationOrder,
} from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card.service.test-utils";
import { getSavedCardCustomerReference } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-customer-reference";
import { makeSavedCardsRpcHandlers } from "@deskohub/workspace-backend/features/account/saved-cards-rpc-handlers";
import { makeWorkspaceCustomerApiLayer } from "@deskohub/workspace-backend/features/customer-api/customer-api";
import { accountTargetFingerprint } from "@deskohub/workspace-backend/features/feature-flags/backend/feature-flag-classification";
import { releasedWhile } from "@deskohub/workspace-backend/features/feature-flags/backend/fixed-release-switches.test-utils";
import {
  isFlagEnabled,
  makeRequestFlagEvaluation,
  makeRunEvaluations,
} from "@deskohub/workspace-backend/features/feature-flags/backend/request-flag-evaluation";
import { getCurrentFeatureFlagAudience } from "@deskohub/workspace-backend/features/feature-flags/backend/subject";
import { publishedPaymentDocuments } from "@deskohub/workspace-backend/features/legal/published-payment-documents";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "@deskohub/workspace-backend/features/passes/backend/cowork-unlimited-auto-renewal-release-gate";
import { localWorkspaceAvailabilityLoads } from "@deskohub/workspace-backend/features/reservation/backend/workspace-availability-loads";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import {
  PreviewTaskPublication,
  previewTaskPublication,
} from "@deskohub/workspace-backend/shared/backend/queue/preview-task-publication";
import { makeMemoryRequestBudget } from "@deskohub/workspace-backend/shared/backend/request-budget/memory-request-budget.test-utils";
import { withWorkspaceRequestContext } from "@deskohub/workspace-backend/shared/backend/workspace-request-context";
import {
  PreviewExternalProviders,
  previewExternalProviders,
} from "@deskohub/workspace-backend/shared/preview-external-providers";
import { ordinaryHostStatement } from "@deskohub/workspace-backend/shared/preview-host-markers.test-utils";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
} from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { routerRequestContext } from "@deskohub/workspace-backend/shared/router-request-context";
import { toWebHandler } from "@deskohub/workspace-backend/shared/web-handler";
import {
  consentBannerRevision,
  customerAnalyticsConsentHeader,
} from "@deskohub/workspace-customer-api/consent-banner";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { getPostHogAccountDistinctId } from "@deskohub/workspace-domain/features/account/posthog-account-distinct-id";
import {
  layerCallerContextClient,
  SavedCardsRpcs,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option } from "effect";
import { RpcTest } from "effect/rpc";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  testCustomerSession,
  testLinkedAccount,
} from "@/features/account/backend/account-operations.test-utils";
import {
  AccountAvatarReleaseGate,
  PasskeyReleaseGate,
  SavedPaymentMethodsReleaseGate,
} from "@/features/account/backend/account-release-gates";
import { CustomerRequestOrigins } from "@/features/account/backend/auth/customer-request-origins.service";
import {
  type CustomerAccountSession,
  CustomerAuthentication,
} from "@/features/account/backend/customer-authentication.service";
import { CustomerReservationHistoryWithAccessService } from "@/features/account/backend/customer-reservation-history-with-access.service";
import { SavedCardService } from "@/features/account/backend/saved-card.service";
import { customerAccountUnavailable } from "@/features/account/customer-account";
import { ReservationInvoicePdfService } from "@/features/accounting/backend/reservation-invoice-pdf.service";
import { CheckoutService } from "@/features/checkout/backend/checkout";
import { CheckoutPaymentPageService } from "@/features/checkout/backend/checkout/checkout-payment-page.service";
import { CheckoutPaymentRetryService } from "@/features/checkout/backend/checkout/checkout-payment-retry.service";
import { CheckoutPricingService } from "@/features/checkout/backend/checkout/checkout-pricing.service";
import { CheckoutStatusService } from "@/features/checkout/backend/checkout/checkout-status.service";
import { PayableCheckout } from "@/features/checkout/backend/checkout/payable-checkout.service";
import { releaseGateForRunOverFlags } from "@/features/feature-flags/backend/release-cohorts.test-utils";
import { WorkspaceFeatureFlagServiceMock } from "@/features/feature-flags/backend/workspace-feature-flag.service.mock";
import {
  AnalyticsConsentLedger,
  AnalyticsConsentUnavailable,
} from "@/features/legal/backend/analytics-consent-ledger";
import { MeetingRoomReleaseGate } from "@/features/meeting-room/backend/meeting-room-release-gate";
import { OfficeReleaseGate } from "@/features/office/backend/office-release-gate";
import { CoworkPassesReleaseGate } from "@/features/passes/backend/cowork-passes-release-gate";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { AdvisoryAvailabilityInventory } from "@/features/reservation/backend/availability-inventory";
import { OvernightStayReleaseGate } from "@/features/reservation/backend/overnight-stay-release-gate";
import { ReservationAccessService } from "@/features/reservation/backend/reservation-access.service";
import { ReservationAuthorizationService } from "@/features/reservation/backend/reservation-authorization.service";
import { WorkspaceAvailabilityService } from "@/features/reservation/backend/workspace-availability.service";
import { WorkspaceReservationService } from "@/features/reservation/backend/workspace-reservation.service";
import { ReservationInviteeEmailKeys } from "@/features/reservation-invitees/backend/reservation-invitee-email-keys.service";
import { ReservationInviteeNoticeWorker } from "@/features/reservation-invitees/backend/reservation-invitee-notice-worker";
import { ReservationInvitees } from "@/features/reservation-invitees/backend/reservation-invitees.service";
import { TeamTableReleaseGate } from "@/features/team-table/backend/team-table-release-gate";
import { WithdrawalRepository } from "@/features/withdrawal/backend/withdrawal.repository";
import { WithdrawalService } from "@/features/withdrawal/backend/withdrawal.service";
import { WithdrawalReleaseGate } from "@/features/withdrawal/backend/withdrawal-release-gate";
import { WorkspaceRouterRequestContext } from "@/shared/backend/workspace-router-request-context";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import { makeRecordingWorkspaceDatabase } from "@/shared/testing/workspace-recording-database.test-utils";
import {
  CustomerAccountLayers,
  type CustomerAccountServiceLayers,
  websiteAccountHost,
} from "./customer-account-layers";
import {
  answerInEachReleaseCohort,
  type CustomerApiCall,
  currentAccountResolving,
  customerApiRequest,
  expectEachCohortAnsweredAlone,
  inReleaseCohort,
  linkedAccountServices,
  makeCustomerApiTestServer,
  testCustomerEndpointGuards,
  trustedOrigin,
} from "./customer-api.test-utils";
import { CustomerBookingCatalogLayers } from "./customer-booking-catalog-layers";
import { CustomerBookingCheckoutLayers } from "./customer-booking-checkout-layers";
import { CustomerCheckoutOperations } from "./customer-checkout-operations.service";
import { CustomerInvitedReservationsService } from "./customer-invited-reservations.service";
import { CustomerPassLayers } from "./customer-pass-layers";
import { CustomerReservationLayers } from "./customer-reservation-layers";

const orderId = NexiOrderIdSchema.make("dhcard012345abcdef");
const contractId = NexiContractIdSchema.make("dh000000000001");
const hostedPage = "https://hpp.nexi.test/saved-card";
const card = { contractId, circuit: "VISA", suffix: "4242" } as const;

let savedCardBuilds: number;
let listCalls: string[];
let enrollmentCalls: Array<
  readonly [string, string, string | undefined, string | undefined]
>;
let verificationCalls: string[];
let cancellationCalls: string[];
let removalCalls: string[];

beforeEach(() => {
  savedCardBuilds = 0;
  listCalls = [];
  enrollmentCalls = [];
  verificationCalls = [];
  cancellationCalls = [];
  removalCalls = [];
});

const savedCards = () =>
  Layer.effect(
    SavedCardService,
    Effect.sync(() => {
      savedCardBuilds += 1;
      return SavedCardService.of({
        listCards: (accountId) =>
          Effect.sync(() => {
            listCalls.push(accountId);
            return [card];
          }),
        startEnrollment: (accountId, locale, renewalOrder, returnTarget) =>
          Effect.sync(() => {
            enrollmentCalls.push([
              accountId,
              locale,
              renewalOrder,
              returnTarget,
            ]);
            return { hostedPage, orderId };
          }),
        startEnrollmentOnce: () =>
          Effect.die("startEnrollmentOnce is unused in test"),
        verifyEnrollment: (accountId, checkedOrderId) =>
          Effect.sync(() => {
            verificationCalls.push(`${accountId}:${checkedOrderId}`);
            return "confirmed" as const;
          }),
        cancelEnrollment: (accountId, checkedOrderId) =>
          Effect.sync(() => {
            cancellationCalls.push(`${accountId}:${checkedOrderId}`);
            return "cancelled" as const;
          }),
        reconcileEnrollmentByOrderId: () =>
          Effect.die("reconcileEnrollmentByOrderId is unused in test"),
        removeCard: (accountId, removedContractId) =>
          Effect.sync(() => {
            removalCalls.push(`${accountId}:${removedContractId}`);
          }),
        prepareDeletion: Effect.die("prepareDeletion is unused in test"),
        deactivateAllForDeletion: Effect.die(
          "deactivateAllForDeletion is unused in test"
        ),
      });
    })
  );

const defectingSavedCards = () =>
  Layer.effect(
    SavedCardService,
    Effect.suspend(() => {
      savedCardBuilds += 1;
      return Effect.die("SavedCardService must not be constructed");
    })
  );

const apiFor = (enabled: boolean) =>
  makeCustomerApiTestServer({
    services: { ...linkedAccountServices, savedCards: savedCards() },
    savedPaymentMethodsRelease:
      SavedPaymentMethodsReleaseGate.fromDecision(enabled),
  });

const getCards: CustomerApiCall = {
  method: "GET",
  path: "/account/saved-cards",
};

const authorizedEnrollment = (enabled = true) => {
  const harness = makeHarness();
  const enrollment = seedEnrollment(harness.repository, {
    orderId,
    providerContractId: contractId,
    customerAccountId: testLinkedAccount.accountId,
    providerCustomerId: getSavedCardCustomerReference(
      testLinkedAccount.accountId
    ),
  });
  harness.nexi.orders.set(
    enrollment.orderId,
    verificationOrder(enrollment.orderId, "AUTHORIZED")
  );
  harness.nexi.contracts = [cardContract(enrollment.providerContractId)];
  const service = Layer.effect(
    SavedCardService,
    Effect.suspend(() => {
      savedCardBuilds += 1;
      return harness.provide(Effect.service(SavedCardService));
    })
  );
  const api = makeCustomerApiTestServer({
    services: { ...linkedAccountServices, savedCards: service },
    savedPaymentMethodsRelease:
      SavedPaymentMethodsReleaseGate.fromDecision(enabled),
  });
  return { api, harness, service };
};

const savedCardsRpc = RpcTest.makeClient(SavedCardsRpcs);

/** One call to the RPC methods over `savedCards`, as the same customer. */
const callRpc = async <A, E>(
  savedCards: Layer.Layer<SavedCardService, { readonly _tag: string }>,
  call: (client: Effect.Success<typeof savedCardsRpc>) => Effect.Effect<A, E>
) => {
  const database = await makeRecordingWorkspaceDatabase();
  const host = Layer.mergeAll(
    ordinaryHostStatement,
    database.layer,
    Layer.succeed(CustomerAuthentication, {
      currentUser: Effect.succeed(testCustomerSession),
    }),
    Layer.succeed(WorkspaceSessionAuthority, { getSession: async () => null }),
    linkedAccountServices.reviewAccounts,
    releasedWhile((key) => key === "saved_payment_methods"),
    configured({ WORKSPACE_DEPLOYMENT_STAGE: "production" })
  );
  return Effect.runPromise(
    savedCardsRpc.pipe(
      Effect.flatMap(call),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          makeSavedCardsRpcHandlers({
            currentAccount: linkedAccountServices.currentAccount,
            savedCards,
          }),
          CallerContextLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "en-US",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          })
        ).pipe(Layer.provide(host))
      )
    )
  );
};

describe("GET /account/saved-cards", () => {
  testCustomerEndpointGuards(getCards);

  test("returns disabled without loading cards while the gate is closed", async () => {
    const api = apiFor(false);
    const response = await api.handle(customerApiRequest(getCards));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: false, cards: [] });
    expect(listCalls).toEqual([]);
    expect(savedCardBuilds).toBe(0);
  });

  test("returns only the linked account's masked card details while enabled", async () => {
    const api = apiFor(true);
    const response = await api.handle(customerApiRequest(getCards));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: true, cards: [card] });
    expect(listCalls).toEqual([testLinkedAccount.accountId]);
    expect(savedCardBuilds).toBe(1);
  });

  test("answers overlapping reads as their own saved-card release cohort decides", async () => {
    expectEachCohortAnsweredAlone(
      await answerInEachReleaseCohort({
        serve: (featureFlags) =>
          makeCustomerApiTestServer({
            services: { ...linkedAccountServices, savedCards: savedCards() },
            savedPaymentMethodsRelease: releaseGateForRunOverFlags(
              SavedPaymentMethodsReleaseGate,
              featureFlags
            ),
          }),
        send: (cohort) => customerApiRequest(inReleaseCohort(getCards, cohort)),
      })
    );
  });

  test("answers overlapping enrollment and removal requests by their own release cohort", async () => {
    for (const call of [startEnrollment, removeCard]) {
      expectEachCohortAnsweredAlone(
        await answerInEachReleaseCohort({
          serve: (featureFlags) =>
            makeCustomerApiTestServer({
              services: { ...linkedAccountServices, savedCards: savedCards() },
              savedPaymentMethodsRelease: releaseGateForRunOverFlags(
                SavedPaymentMethodsReleaseGate,
                featureFlags
              ),
            }),
          send: (cohort) => customerApiRequest(inReleaseCohort(call, cohort)),
        })
      );
    }
  });

  test("finishes provider reconciliation when a saved-card read disconnects", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { api, harness } = authorizedEnrollment();
    harness.nexi.beforeRead = Effect.promise(() => {
      started.resolve();
      return release.promise;
    });
    const client = new AbortController();
    const responsePromise = api.handle(
      customerApiRequest({ ...getCards, signal: client.signal })
    );

    await started.promise;
    client.abort();
    release.resolve();
    const response = await responsePromise;

    expect(response.status).toBe(499);
    expect(harness.repository.enrollments[0]?.state).toBe("confirmed");
    expect(harness.repository.contracts).toHaveLength(1);
  });
});

const startEnrollment: CustomerApiCall = {
  method: "POST",
  path: "/account/saved-cards/enrollments",
  body: { locale: "en-US", returnTarget: "native-app" },
};

const grantedHeaders = {
  [customerAnalyticsConsentHeader]: String(consentBannerRevision),
};
const target = getPostHogAccountDistinctId(testLinkedAccount.accountId);

const targetedCards = (session = testCustomerSession) => {
  const reads: string[] = [];
  let decision: "grant" | "withdraw" | "missing" | "unavailable" = "grant";
  const analyticsConsentLedger = Layer.mock(AnalyticsConsentLedger, {
    currentDecision: (id) => {
      reads.push(id);
      if (decision === "unavailable")
        return Effect.fail(
          new AnalyticsConsentUnavailable({ cause: new Error("outage") })
        );
      return Effect.succeed(
        decision === "missing"
          ? Option.none()
          : Option.some({
              decision,
              source: "preference" as const,
              locale: "cs-CZ" as const,
              documentHash: "test-version",
              decidedAt: Temporal.Instant.from("2026-01-01T10:00:00Z"),
            })
      );
    },
  });
  const { evaluateRequestFlags } = makeRequestFlagEvaluation({
    classification: async () => ({
      classified: true,
      values: {},
      accountTargets: {
        saved_payment_methods: [accountTargetFingerprint(target)],
      },
    }),
    audience: getCurrentFeatureFlagAudience(undefined),
    remoteEvaluationPolicy: Effect.succeed("allowed"),
    featureFlags: Effect.die("A private card release must not call /flags"),
  });
  const flags = WorkspaceFeatureFlagServiceMock({
    isEnabled: (key) =>
      evaluateRequestFlags(makeRunEvaluations(), [key]).pipe(
        Effect.flatMap((values) => isFlagEnabled(values, key))
      ),
  });
  const api = makeCustomerApiTestServer({
    session,
    services: {
      ...linkedAccountServices,
      analyticsConsentLedger,
      savedCards: savedCards(),
    },
    savedPaymentMethodsRelease: releaseGateForRunOverFlags(
      SavedPaymentMethodsReleaseGate,
      flags
    ),
  });
  const send = (
    call: CustomerApiCall,
    headers: CustomerApiCall["headers"] = grantedHeaders
  ) => api.handle(customerApiRequest({ ...call, headers }));
  return {
    send,
    reads,
    decide: (choice: typeof decision) => {
      decision = choice;
    },
  };
};

describe("account-targeted saved cards on the customer API", () => {
  test("opens reads and enrollment only for a verified account with a current device and account grant", async () => {
    const api = targetedCards();
    const [granted, declined] = await Promise.all([
      api.send(getCards),
      api.send(getCards, {}),
    ]);
    expect(await granted.json()).toEqual({ enabled: true, cards: [card] });
    expect(await declined.json()).toEqual({ enabled: false, cards: [] });
    expect(api.reads).toEqual([testLinkedAccount.accountId]);
    expect((await api.send(startEnrollment)).status).toBe(200);
    expect(enrollmentCalls).toHaveLength(1);
    // A revocation made on another device takes effect on the next request.
    for (const choice of ["withdraw", "missing", "unavailable"] as const) {
      api.decide(choice);
      expect((await api.send(startEnrollment)).status).toBe(404);
    }
    expect(enrollmentCalls).toHaveLength(1);
  });

  test("ignores caller identity and absent, expired, malformed or duplicate evidence without reading the ledger", async () => {
    const api = targetedCards();
    for (const value of [
      undefined,
      String(consentBannerRevision - 1),
      "true",
      `${consentBannerRevision}, ${consentBannerRevision}`,
    ]) {
      const response = await api.send(startEnrollment, {
        [customerAnalyticsConsentHeader]: value,
        "x-posthog-distinct-id": target,
      });
      expect(response.status).toBe(404);
    }
    expect(api.reads).toEqual([]);
    expect(enrollmentCalls).toEqual([]);
    expect(savedCardBuilds).toBe(0);
  });

  test("a different or deleting account cannot claim the targeted account", async () => {
    const other = customerAccountIdSchema.make("second-test-account");
    const api = targetedCards({ ...testCustomerSession, accountId: other });
    const response = await api.send(startEnrollment, {
      ...grantedHeaders,
      "x-posthog-distinct-id": target,
    });
    expect(response.status).toBe(404);
    expect(api.reads).toEqual([other]);
    const deleting = targetedCards({
      ...testCustomerSession,
      deletionRequested: true,
    });
    expect((await deleting.send(startEnrollment)).status).toBe(404);
    expect(deleting.reads).toEqual([]);
    expect(enrollmentCalls).toEqual([]);
    expect(savedCardBuilds).toBe(0);
  });
});

describe("POST /account/saved-cards/enrollments", () => {
  testCustomerEndpointGuards(startEnrollment);

  test("refuses a new hosted enrollment while the feature is closed without constructing SavedCardService", async () => {
    const api = makeCustomerApiTestServer({
      services: {
        ...linkedAccountServices,
        savedCards: defectingSavedCards(),
      },
      savedPaymentMethodsRelease:
        SavedPaymentMethodsReleaseGate.fromDecision(false),
    });
    const response = await api.handle(customerApiRequest(startEnrollment));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      _tag: "CustomerSavedPaymentMethodsUnavailable",
    });
    expect(enrollmentCalls).toEqual([]);
    expect(savedCardBuilds).toBe(0);
  });

  test("returns the private hosted page and order id for a native return", async () => {
    const api = apiFor(true);
    const response = await api.handle(customerApiRequest(startEnrollment));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ hostedPage, orderId });
    expect(enrollmentCalls).toEqual([
      [testLinkedAccount.accountId, "en-US", undefined, "native-app"],
    ]);
    expect(savedCardBuilds).toBe(1);
  });
});

const verifyEnrollment: CustomerApiCall = {
  method: "POST",
  path: "/account/saved-cards/enrollments/verify",
  body: { orderId },
};

const cancelEnrollment: CustomerApiCall = {
  ...verifyEnrollment,
  body: { orderId, cancelled: true },
};

describe("POST /account/saved-cards/enrollments/verify", () => {
  testCustomerEndpointGuards(verifyEnrollment);

  test("verifies an owned enrollment after the feature has been disabled", async () => {
    const api = apiFor(false);
    const response = await api.handle(customerApiRequest(verifyEnrollment));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "confirmed" });
    expect(verificationCalls).toEqual([
      `${testLinkedAccount.accountId}:${orderId}`,
    ]);
    expect(savedCardBuilds).toBe(1);
  });

  test("preserves ownership on an ordinary host with the feature disabled", async () => {
    const { api, harness } = authorizedEnrollment(false);
    const otherOrderId = NexiOrderIdSchema.make("dhcardabcdef012345");
    const otherAccountId = customerAccountIdSchema.make("other-card-owner");
    seedEnrollment(harness.repository, {
      orderId: otherOrderId,
      providerContractId: NexiContractIdSchema.make("dh000000000099"),
      customerAccountId: otherAccountId,
      providerCustomerId: getSavedCardCustomerReference(otherAccountId),
    });

    const foreign = await api.handle(
      customerApiRequest({
        ...verifyEnrollment,
        body: { orderId: otherOrderId },
      })
    );
    expect(foreign.status).toBe(200);
    expect(await foreign.json()).toEqual({ status: "not_found" });

    const owned = await api.handle(customerApiRequest(verifyEnrollment));
    expect(owned.status).toBe(200);
    expect(await owned.json()).toEqual({ status: "confirmed" });
    expect(savedCardBuilds).toBe(2);
  });

  test("cancels a saved-card enrollment for its owner", async () => {
    const api = apiFor(false);
    const response = await api.handle(customerApiRequest(cancelEnrollment));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "cancelled" });
    expect(cancellationCalls).toEqual([
      `${testLinkedAccount.accountId}:${orderId}`,
    ]);
    expect(savedCardBuilds).toBe(1);
  });

  test("rejects renewal replacement order ids from the saved-card return endpoint", async () => {
    const api = makeCustomerApiTestServer({
      services: {
        ...linkedAccountServices,
        savedCards: defectingSavedCards(),
      },
      savedPaymentMethodsRelease:
        SavedPaymentMethodsReleaseGate.fromDecision(false),
    });
    const response = await api.handle(
      customerApiRequest({
        ...verifyEnrollment,
        body: { orderId: "dhswap012345abcdef", cancelled: true },
      })
    );

    expect(response.status).toBe(400);
    expect(cancellationCalls).toEqual([]);
    expect(verificationCalls).toEqual([]);
    expect(savedCardBuilds).toBe(0);
  });
});

const removeCard: CustomerApiCall = {
  method: "POST",
  path: "/account/saved-cards/remove",
  body: { contractId },
};

describe("POST /account/saved-cards/remove", () => {
  testCustomerEndpointGuards(removeCard);

  test("refuses removal before contacting Nexi or constructing SavedCardService while the gate is closed", async () => {
    const api = makeCustomerApiTestServer({
      services: {
        ...linkedAccountServices,
        savedCards: defectingSavedCards(),
      },
      savedPaymentMethodsRelease:
        SavedPaymentMethodsReleaseGate.fromDecision(false),
    });
    const response = await api.handle(customerApiRequest(removeCard));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      _tag: "CustomerSavedPaymentMethodsUnavailable",
    });
    expect(removalCalls).toEqual([]);
    expect(savedCardBuilds).toBe(0);
  });

  test("removes only the requested account's contract when enabled", async () => {
    const api = apiFor(true);
    const response = await api.handle(customerApiRequest(removeCard));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "removed" });
    expect(removalCalls).toEqual([
      `${testLinkedAccount.accountId}:${contractId}`,
    ]);
    expect(savedCardBuilds).toBe(1);
  });
});

describe("deferred SavedCardService acquisition on negative account states", () => {
  const negativeStandings = [
    {
      label: "unlinked account",
      session: testCustomerSession,
      currentAccount: currentAccountResolving((session) => ({
        kind: "profile-missing",
        session,
        reviewMarker: "absent",
      })),
      getResponse: { status: 200, body: { enabled: false, cards: [] } },
      mutationResponse: {
        status: 409,
        body: {
          _tag: "CustomerAccountLinkRequired",
          reason: "profile-missing",
        },
      },
    },
    {
      label: "deletion-pending account",
      session: { ...testCustomerSession, deletionRequested: true },
      currentAccount: linkedAccountServices.currentAccount,
      getResponse: { status: 200, body: { enabled: false, cards: [] } },
      mutationResponse: {
        status: 409,
        body: {
          _tag: "CustomerAccountLinkRequired",
          reason: "deletion-pending",
        },
      },
    },
    {
      label: "review account",
      session: testCustomerSession,
      currentAccount: currentAccountResolving((session) => ({
        kind: "review",
        session,
        reviewMarker: "present",
      })),
      getResponse: { status: 200, body: { enabled: false, cards: [] } },
      mutationResponse: {
        status: 503,
        body: { _tag: "CustomerServiceUnavailable" },
      },
    },
    {
      label: "unavailable account standing",
      session: testCustomerSession,
      currentAccount: currentAccountResolving((session) => ({
        kind: "unavailable",
        session,
        reviewMarker: "absent",
        failure: customerAccountUnavailable("account-link.read"),
      })),
      getResponse: {
        status: 503,
        body: { _tag: "CustomerServiceUnavailable" },
      },
      mutationResponse: {
        status: 503,
        body: { _tag: "CustomerServiceUnavailable" },
      },
    },
    {
      label: "session ended before account peek",
      session: testCustomerSession,
      currentAccount: currentAccountResolving(() => ({ kind: "signed-out" })),
      getResponse: {
        status: 401,
        body: { _tag: "CustomerSessionRequired" },
      },
      mutationResponse: {
        status: 401,
        body: { _tag: "CustomerSessionRequired" },
      },
    },
  ] as const;

  test("refuses every saved-card route before constructing SavedCardService", async () => {
    for (const scenario of negativeStandings) {
      const api = makeCustomerApiTestServer({
        session: scenario.session,
        services: {
          ...linkedAccountServices,
          currentAccount: scenario.currentAccount,
          savedCards: defectingSavedCards(),
        },
        savedPaymentMethodsRelease:
          SavedPaymentMethodsReleaseGate.fromDecision(true),
      });

      const read = await api.handle(customerApiRequest(getCards));
      expect(read.status).toBe(scenario.getResponse.status);
      expect(await read.json()).toEqual(scenario.getResponse.body);

      for (const call of [
        startEnrollment,
        removeCard,
        verifyEnrollment,
        cancelEnrollment,
      ]) {
        const response = await api.handle(customerApiRequest(call));
        expect(response.status).toBe(scenario.mutationResponse.status);
        expect(await response.json()).toEqual(scenario.mutationResponse.body);
      }
    }

    expect(savedCardBuilds).toBe(0);
  });
});

type PreviewMarkerPlacement = "host" | "build-only" | "request-only";

const makePreviewCustomerApi = (options: {
  readonly marker: Layer.Layer<never>;
  readonly placement: PreviewMarkerPlacement;
  readonly config?: Layer.Layer<never>;
  readonly session?: CustomerAccountSession | null;
  readonly currentAccount?: CustomerAccountServiceLayers["currentAccount"];
}) => {
  const session =
    options.session === undefined ? testCustomerSession : options.session;
  const budget = makeMemoryRequestBudget();
  const baseServices = Layer.mergeAll(
    Layer.succeed(CustomerAuthentication, {
      currentUser: Effect.succeed(session),
    }),
    CustomerRequestOrigins.fromAuthority({
      isTrustedOrigin: async (origin) => origin === trustedOrigin,
    }),
    budget.layer,
    Layer.succeed(CustomerAccountLayers, {
      services: {
        ...linkedAccountServices,
        ...(options.currentAccount && {
          currentAccount: options.currentAccount,
        }),
        savedCards: defectingSavedCards(),
      },
      releases: {
        referralRelease: ReferralReleaseGate.fromDecision(false),
        passkeyRelease: PasskeyReleaseGate.fromDecision(false),
        avatarRelease: AccountAvatarReleaseGate.fromDecision(false),
      },
      savedPaymentMethodsRelease:
        SavedPaymentMethodsReleaseGate.fromDecision(true),
      host: websiteAccountHost,
    }),
    Layer.succeed(CustomerBookingCatalogLayers, {
      teamTableRelease: TeamTableReleaseGate.fromDecision(false),
      paymentDocuments: publishedPaymentDocuments(
        CoworkUnlimitedAutoRenewalReleaseGate.fromDecision(false)
      ),
      pricing: Layer.mock(CheckoutPricingService, {}),
      inventory: Layer.mock(AdvisoryAvailabilityInventory, {}),
      availability: Layer.mergeAll(
        Layer.mock(WorkspaceAvailabilityService, {}),
        Layer.mock(PayableCheckout, {}),
        TestSealedStateKeys
      ),
      availabilityLoads: localWorkspaceAvailabilityLoads,
      sealedStateKeys: TestSealedStateKeys,
      entryPackQuote: Layer.mergeAll(
        CoworkPassesReleaseGate.fromDecision(false),
        linkedAccountServices.currentAccount,
        Layer.unwrap(
          Effect.promise(
            async () => (await makeRecordingWorkspaceDatabase()).layer
          )
        )
      ),
      releases: {
        meetingRoom: MeetingRoomReleaseGate.fromDecision(true),
        office: OfficeReleaseGate.fromDecision(false),
        overnightStay: OvernightStayReleaseGate.fromDecision(false),
        referral: ReferralReleaseGate.fromDecision(false),
      },
    }),
    Layer.succeed(CustomerBookingCheckoutLayers, {
      operations: Layer.mock(CustomerCheckoutOperations, {}),
      checkout: Layer.mock(CheckoutService, {}),
      inventory: Layer.mock(AdvisoryAvailabilityInventory, {}),
      passes: CoworkPassesReleaseGate.fromDecision(false),
      releases: {
        office: OfficeReleaseGate.fromDecision(false),
        overnightStay: OvernightStayReleaseGate.fromDecision(false),
        referral: ReferralReleaseGate.fromDecision(false),
      },
    }),
    Layer.succeed(CustomerReservationLayers, {
      orderLocale: () => Effect.succeed(null),
      invitedReservations: () =>
        Layer.mock(CustomerInvitedReservationsService, {}),
      invitationResend: Layer.mergeAll(
        Layer.mock(WorkspaceDatabaseAdvisoryLock, {}),
        Layer.mock(WorkspaceReservationRepository, {}),
        Layer.mock(WorkspaceReservationService, {}),
        Layer.mock(ReservationInvitees, {}),
        Layer.mock(ReservationInviteeNoticeWorker, {}),
        Layer.mock(WithdrawalRepository, {
          findByContract: () => Effect.succeed(Option.none()),
        })
      ),
      invitationAdd: Layer.mergeAll(
        Layer.mock(WorkspaceDatabaseAdvisoryLock, {}),
        Layer.mock(WorkspaceReservationRepository, {}),
        Layer.mock(WorkspaceReservationService, {}),
        Layer.mock(ReservationInvitees, {}),
        Layer.mock(ReservationInviteeNoticeWorker, {}),
        Layer.mock(WithdrawalRepository, {
          findByContract: () => Effect.succeed(Option.none()),
        }),
        Layer.unwrap(
          Effect.promise(
            async () => (await makeRecordingWorkspaceDatabase()).layer
          )
        ),
        ReservationInviteeEmailKeys.OverSealedStateKeys.pipe(
          Layer.provide(TestSealedStateKeys)
        )
      ),
      currentAccount: linkedAccountServices.currentAccount,
      history: () =>
        Layer.mock(CustomerReservationHistoryWithAccessService, {}),
      authorization: Layer.mock(ReservationAuthorizationService, {}),
      checkoutStatus: Layer.mock(CheckoutStatusService, {}),
      paymentPage: () => Layer.mock(CheckoutPaymentPageService, {}),
      paymentRetry: () => Layer.mock(CheckoutPaymentRetryService, {}),
      access: () => Layer.mock(ReservationAccessService, {}),
      invoice: () => Layer.mock(ReservationInvoicePdfService, {}),
      withdrawals: Layer.mergeAll(
        Layer.mock(WithdrawalService, {}),
        WithdrawalReleaseGate.fromDecision(false)
      ),
      withdrawalRecords: Layer.mock(WithdrawalRepository, {
        findByContract: () => Effect.succeed(Option.none()),
      }),
    }),
    CustomerPassLayers.withLayers({
      release: CoworkPassesReleaseGate.fromDecision(false),
      currentAccount: linkedAccountServices.currentAccount,
    })
  );

  const requestContext =
    options.placement === "request-only"
      ? routerRequestContext(
          (headers) =>
            <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              withWorkspaceRequestContext(headers)(effect).pipe(
                Effect.provide(options.marker)
              )
        )
      : WorkspaceRouterRequestContext;

  const apiLayer = makeWorkspaceCustomerApiLayer(requestContext).pipe(
    Layer.provide(baseServices),
    options.placement === "build-only"
      ? Layer.provide(options.marker)
      : (layer) => layer
  );

  return toWebHandler(apiLayer, {
    layer: options.placement === "host" ? options.marker : Layer.empty,
    configuration: options.config,
    memoMap: Layer.makeMemoMapUnsafe(),
  });
};

describe("installed PR preview saved-card customer API guards", () => {
  const apiRuntime = runtimeFor(1878, "api");
  const apiBinding = bindingFor(apiRuntime);
  const apiSettings = runtimeSettingsFor(apiRuntime);
  const workerRuntime = runtimeFor(1878, "tasks-worker");
  const forgedExternal: Layer.Layer<PreviewExternalProviders> = Reflect.apply(
    Layer.succeed,
    undefined,
    [PreviewExternalProviders, undefined]
  );
  const forgedTask: Layer.Layer<PreviewTaskPublication> = Reflect.apply(
    Layer.succeed,
    undefined,
    [PreviewTaskPublication, undefined]
  );

  const previewMarkers: readonly {
    readonly label: string;
    readonly marker: Layer.Layer<never>;
    readonly config?: Layer.Layer<never>;
  }[] = [
    {
      label: "verified mock checkout opt-in",
      marker: previewExternalProviders({
        binding: apiBinding,
        role: "api",
        checkoutPayment: "mock",
      }),
      config: configured(apiSettings),
    },
    {
      label: "external-only marker without mock opt-in",
      marker: previewExternalProviders({
        binding: apiBinding,
        role: "api",
      }),
      config: configured(apiSettings),
    },
    {
      label: "external-only marker with absent installation settings",
      marker: previewExternalProviders(undefined),
    },
    {
      label: "external-only marker with mismatched worker settings",
      marker: previewExternalProviders({
        binding: apiBinding,
        role: "api",
        checkoutPayment: "mock",
      }),
      config: configured({
        ...runtimeSettingsFor(workerRuntime),
        WORKSPACE_DEPLOYMENT_STAGE: "production",
      }),
    },
    {
      label: "forged undefined PreviewExternalProviders",
      marker: forgedExternal,
    },
    {
      label: "task-only valid PreviewTaskPublication",
      marker: previewTaskPublication({
        binding: apiBinding,
        role: "api",
        access: {
          get: Effect.die("unused"),
          invalidate: () => Effect.void,
        },
        transport: Object.assign(() => Promise.reject(new Error("unused")), {
          preconnect: globalThis.fetch.preconnect,
        }),
      }),
      config: configured(apiSettings),
    },
    {
      label: "task-only absent PreviewTaskPublication",
      marker: previewTaskPublication(undefined),
    },
    {
      label: "forged undefined PreviewTaskPublication",
      marker: forgedTask,
    },
  ];

  test("disables saved cards across every installed preview marker shape and placement even with release open", async () => {
    const placements: readonly PreviewMarkerPlacement[] = [
      "host",
      "build-only",
      "request-only",
    ];
    for (const placement of placements) {
      for (const { marker, config } of previewMarkers) {
        const handle = makePreviewCustomerApi({ marker, placement, config });

        const list = await handle(customerApiRequest(getCards));
        expect(list.status).toBe(200);
        expect(await list.json()).toEqual({ enabled: false, cards: [] });

        const start = await handle(customerApiRequest(startEnrollment));
        expect(start.status).toBe(404);
        expect(await start.json()).toEqual({
          _tag: "CustomerSavedPaymentMethodsUnavailable",
        });

        const remove = await handle(customerApiRequest(removeCard));
        expect(remove.status).toBe(404);
        expect(await remove.json()).toEqual({
          _tag: "CustomerSavedPaymentMethodsUnavailable",
        });

        for (const call of [verifyEnrollment, cancelEnrollment]) {
          const verified = await handle(customerApiRequest(call));
          expect(verified.status).toBe(503);
          expect(await verified.json()).toEqual({
            _tag: "CustomerServiceUnavailable",
          });
        }
      }
    }

    expect(savedCardBuilds).toBe(0);
  });

  test("verify preserves session, origin, validation and account link checks on an installed preview", async () => {
    const marker = previewExternalProviders({
      binding: apiBinding,
      role: "api",
      checkoutPayment: "mock",
    });
    const config = configured(apiSettings);

    const signedOut = makePreviewCustomerApi({
      marker,
      placement: "host",
      config,
      session: null,
    });
    const unauth = await signedOut(customerApiRequest(verifyEnrollment));
    expect(unauth.status).toBe(401);
    expect(await unauth.json()).toEqual({ _tag: "CustomerSessionRequired" });

    const crossSite = await signedOut(
      customerApiRequest({
        ...verifyEnrollment,
        headers: {
          "sec-fetch-site": "cross-site",
          origin: "https://attacker.example",
        },
      })
    );
    expect(crossSite.status).toBe(403);
    expect(await crossSite.json()).toEqual({
      _tag: "CustomerRequestRejected",
    });

    const unlinked = makePreviewCustomerApi({
      marker,
      placement: "host",
      config,
      currentAccount: currentAccountResolving((session) => ({
        kind: "profile-missing",
        session,
        reviewMarker: "absent",
      })),
    });
    const missingProfile = await unlinked(customerApiRequest(verifyEnrollment));
    expect(missingProfile.status).toBe(409);
    expect(await missingProfile.json()).toEqual({
      _tag: "CustomerAccountLinkRequired",
      reason: "profile-missing",
    });

    const deleting = makePreviewCustomerApi({
      marker,
      placement: "host",
      config,
      session: { ...testCustomerSession, deletionRequested: true },
    });
    const deletionPending = await deleting(
      customerApiRequest(cancelEnrollment)
    );
    expect(deletionPending.status).toBe(409);
    expect(await deletionPending.json()).toEqual({
      _tag: "CustomerAccountLinkRequired",
      reason: "deletion-pending",
    });

    const badOrder = await unlinked(
      customerApiRequest({
        ...verifyEnrollment,
        body: { orderId: "dhswap012345abcdef" },
      })
    );
    expect(badOrder.status).toBe(400);
    expect(savedCardBuilds).toBe(0);
  });
});

test("a read reconciles authorized and deactivated cards after provider listing failures", async () => {
  const { api, harness } = authorizedEnrollment();
  for (const [call, expectedCards] of [
    [verifyEnrollment, [{ contractId }]],
    [removeCard, []],
  ] as const) {
    harness.nexi.listFailure = nexiNetworkFailure();
    const response = await api.handle(customerApiRequest(call));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      _tag: "CustomerServiceUnavailable",
    });
    delete harness.nexi.listFailure;
    const refreshed = await api.handle(customerApiRequest(getCards));
    expect(refreshed.status).toBe(200);
    expect(await refreshed.json()).toMatchObject({
      enabled: true,
      cards: expectedCards,
    });
  }
});

describe("the RPC methods and the customer API on the same stored cards", () => {
  const foreignOrderId = NexiOrderIdSchema.make("dhcardabcdef012345");
  const foreignContractId = NexiContractIdSchema.make("dh000000000099");
  const otherOwner = customerAccountIdSchema.make("other-card-owner");

  const stocked = () => {
    const fixture = authorizedEnrollment();
    seedEnrollment(fixture.harness.repository, {
      orderId: foreignOrderId,
      providerContractId: foreignContractId,
      customerAccountId: otherOwner,
      providerCustomerId: getSavedCardCustomerReference(otherOwner),
    });
    return fixture;
  };
  const settle = (requested: string, exit: "return" | "cancel") => ({
    api: {
      ...verifyEnrollment,
      body: {
        orderId: requested,
        ...(exit === "cancel" && { cancelled: true }),
      },
    },
    rpc: (client: Effect.Success<typeof savedCardsRpc>) =>
      client["SavedCards.settleEnrollment"]({ orderId: requested, exit }).pipe(
        Effect.map(({ result }) => result)
      ),
  });

  test.each([
    {
      operation: "listing",
      api: getCards,
      rpc: (client: Effect.Success<typeof savedCardsRpc>) =>
        client["SavedCards.list"]().pipe(
          Effect.map((cards) => ({ enabled: true, cards }))
        ),
    },
    { operation: "a return", ...settle(orderId, "return") },
    { operation: "a cancellation", ...settle(orderId, "cancel") },
    {
      operation: "another customer's return",
      ...settle(foreignOrderId, "return"),
    },
    {
      operation: "another customer's cancellation",
      ...settle(foreignOrderId, "cancel"),
    },
  ])("agree on $operation", async ({ api: call, rpc }) => {
    const overApi = stocked();
    const overRpc = stocked();
    const response = await overApi.api.handle(customerApiRequest(call));
    expect(response.status).toBe(200);
    // The wire drops absent card details, so compare what a client reads.
    const answer = JSON.parse(
      JSON.stringify(await callRpc(overRpc.service, rpc))
    );

    expect(answer).toEqual(await response.json());
    const states = ({ harness }: typeof overApi) => ({
      enrollments: harness.repository.enrollments.map(({ orderId, state }) => ({
        orderId,
        state,
      })),
      contracts: harness.repository.contracts.map(
        ({ providerContractId, state }) => ({ providerContractId, state })
      ),
    });
    expect(states(overRpc)).toEqual(states(overApi));
  });

  test("agree on removing a card, and on another customer's", async () => {
    for (const removed of [contractId, foreignContractId]) {
      const overApi = stocked();
      const overRpc = stocked();
      for (const { api, harness } of [overApi, overRpc]) {
        await api.handle(customerApiRequest(verifyEnrollment));
        expect(harness.repository.contracts).toHaveLength(1);
      }
      const response = await overApi.api.handle(
        customerApiRequest({ ...removeCard, body: { contractId: removed } })
      );
      const outcome = await callRpc(overRpc.service, (client) =>
        client["SavedCards.remove"]({ contractId: removed })
      );

      expect(response.status).toBe(200);
      expect(outcome.result).toEqual(await response.json());
      expect(overRpc.harness.nexi.calls).toEqual(overApi.harness.nexi.calls);
      expect(
        overRpc.harness.repository.contracts.map(({ state }) => state)
      ).toEqual(overApi.harness.repository.contracts.map(({ state }) => state));
    }
  });
});
