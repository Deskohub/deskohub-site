import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, test } from "bun:test";
import { NexiOrderIdSchema } from "@deskohub/nexi";
import {
  cardContract,
  makeHarness,
  nexiNetworkFailure,
  seedEnrollment,
  verificationOrder,
} from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card.service.test-utils";
import { getSavedCardCustomerReference } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-customer-reference";
import { Effect, Layer } from "effect";
import { testLinkedAccount } from "@/features/account/backend/account-operations.test-utils";
import { SavedPaymentMethodsReleaseGate } from "@/features/account/backend/account-release-gates";
import { SavedCardService } from "@/features/account/backend/saved-card.service";
import { releaseGateForRunOverFlags } from "@/features/feature-flags/backend/release-cohorts.test-utils";
import {
  answerInEachReleaseCohort,
  type CustomerApiCall,
  customerApiRequest,
  expectEachCohortAnsweredAlone,
  inReleaseCohort,
  linkedAccountServices,
  makeCustomerApiTestServer,
  testCustomerEndpointGuards,
} from "./customer-api.test-utils";

const orderId = NexiOrderIdSchema.make("dhcard012345abcdef");
const contractId = "dh000000000001";
const hostedPage = "https://hpp.nexi.test/saved-card";
const card = { contractId, circuit: "VISA", suffix: "4242" } as const;

let listCalls: string[];
let enrollmentCalls: Array<
  readonly [string, string, string | undefined, string | undefined]
>;
let verificationCalls: string[];
let cancellationCalls: string[];
let removalCalls: string[];

beforeEach(() => {
  listCalls = [];
  enrollmentCalls = [];
  verificationCalls = [];
  cancellationCalls = [];
  removalCalls = [];
});

const savedCards = () =>
  Layer.mock(SavedCardService, {
    listCards: (accountId) =>
      Effect.sync(() => {
        listCalls.push(accountId);
        return [card];
      }),
    startEnrollment: (accountId, locale, renewalOrder, returnTarget) =>
      Effect.sync(() => {
        enrollmentCalls.push([accountId, locale, renewalOrder, returnTarget]);
        return { hostedPage, orderId };
      }),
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
    removeCard: (accountId, removedContractId) =>
      Effect.sync(() => {
        removalCalls.push(`${accountId}:${removedContractId}`);
      }),
  });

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

const authorizedEnrollment = () => {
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
    harness.provide(Effect.service(SavedCardService))
  );
  const api = makeCustomerApiTestServer({
    services: { ...linkedAccountServices, savedCards: service },
    savedPaymentMethodsRelease:
      SavedPaymentMethodsReleaseGate.fromDecision(true),
  });
  return { api, harness };
};

describe("GET /account/saved-cards", () => {
  testCustomerEndpointGuards(getCards);

  test("returns disabled without loading cards while the gate is closed", async () => {
    const api = apiFor(false);
    const response = await api.handle(customerApiRequest(getCards));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: false, cards: [] });
    expect(listCalls).toEqual([]);
  });

  test("returns only the linked account's masked card details while enabled", async () => {
    const api = apiFor(true);
    const response = await api.handle(customerApiRequest(getCards));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: true, cards: [card] });
    expect(listCalls).toEqual([testLinkedAccount.accountId]);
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

describe("POST /account/saved-cards/enrollments", () => {
  testCustomerEndpointGuards(startEnrollment);

  test("refuses a new hosted enrollment while the feature is closed", async () => {
    const api = apiFor(false);
    const response = await api.handle(customerApiRequest(startEnrollment));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      _tag: "CustomerSavedPaymentMethodsUnavailable",
    });
    expect(enrollmentCalls).toEqual([]);
  });

  test("returns the private hosted page and order id for a native return", async () => {
    const api = apiFor(true);
    const response = await api.handle(customerApiRequest(startEnrollment));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ hostedPage, orderId });
    expect(enrollmentCalls).toEqual([
      [testLinkedAccount.accountId, "en-US", undefined, "native-app"],
    ]);
  });
});

const verifyEnrollment: CustomerApiCall = {
  method: "POST",
  path: "/account/saved-cards/enrollments/verify",
  body: { orderId },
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
  });

  test("cancels a saved-card enrollment for its owner", async () => {
    const api = apiFor(false);
    const response = await api.handle(
      customerApiRequest({
        ...verifyEnrollment,
        body: { orderId, cancelled: true },
      })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "cancelled" });
    expect(cancellationCalls).toEqual([
      `${testLinkedAccount.accountId}:${orderId}`,
    ]);
  });

  test("rejects renewal replacement order ids from the saved-card return endpoint", async () => {
    const api = apiFor(false);
    const response = await api.handle(
      customerApiRequest({
        ...verifyEnrollment,
        body: { orderId: "dhswap012345abcdef", cancelled: true },
      })
    );

    expect(response.status).toBe(400);
    expect(cancellationCalls).toEqual([]);
    expect(verificationCalls).toEqual([]);
  });
});

const removeCard: CustomerApiCall = {
  method: "POST",
  path: "/account/saved-cards/remove",
  body: { contractId },
};

describe("POST /account/saved-cards/remove", () => {
  testCustomerEndpointGuards(removeCard);

  test("refuses removal before contacting Nexi while the gate is closed", async () => {
    const api = apiFor(false);
    const response = await api.handle(customerApiRequest(removeCard));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      _tag: "CustomerSavedPaymentMethodsUnavailable",
    });
    expect(removalCalls).toEqual([]);
  });

  test("removes only the requested account's contract when enabled", async () => {
    const api = apiFor(true);
    const response = await api.handle(customerApiRequest(removeCard));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "removed" });
    expect(removalCalls).toEqual([
      `${testLinkedAccount.accountId}:${contractId}`,
    ]);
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
