import { describe, expect, test } from "bun:test";
import {
  ExternalAPIError,
  type NexiContractId,
  type NexiOrder,
  type NexiOrderId,
} from "@deskohub/nexi";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { WorkspaceNexiLayer } from "../../../../shared/backend/config/nexi.config";
import {
  evaluateEnrollmentOrder,
  isPastEnrollmentResolutionWindow,
  SavedCardService,
} from "./saved-card.service";
import {
  accountId,
  callbackOrigin,
  cardContract,
  contractIdOf,
  contractOf,
  customerReference,
  enrollmentOf,
  expectNoSideEffects,
  type Harness,
  locale,
  makeHarness,
  type NexiState,
  nexiNetworkFailure,
  nexiStatus,
  orderIdOf,
  otherAccountId,
  seedContract,
  seedEnrollment,
  sha256Hex,
  verificationOrder,
} from "./saved-card.service.test-utils";
import { getSavedCardCustomerReference } from "./saved-card-customer-reference";

// --- evaluateEnrollmentOrder -----------------------------------------------

describe("evaluateEnrollmentOrder", () => {
  const startedAt = Temporal.Instant.from("2026-12-01T10:00:00Z");
  const orderId = orderIdOf("dhcardverdict1");
  const at = (duration: Temporal.DurationLike) => startedAt.add(duration);

  test.each(["AUTHORIZED", "EXECUTED", " authorized "])(
    "a zero-amount %p card verification is authorized",
    (result) => {
      expect(
        evaluateEnrollmentOrder(
          verificationOrder(orderId, result),
          startedAt,
          at({ minutes: 1 })
        )
      ).toEqual({ kind: "authorized" });
    }
  );

  test("an authorization wins over a terminal verification of the same order", () => {
    const order: NexiOrder = {
      orderId,
      operations: [
        ...verificationOrder(orderId, "DECLINED").operations,
        ...verificationOrder(orderId, "AUTHORIZED").operations,
      ],
    };
    expect(
      evaluateEnrollmentOrder(order, startedAt, at({ minutes: 1 }))
    ).toEqual({ kind: "authorized" });
  });

  test.each([
    {
      name: "a non-zero amount",
      order: verificationOrder(orderId, "AUTHORIZED", "100"),
    },
    {
      name: "another order's verification",
      order: {
        orderId,
        operations: [
          {
            orderId: orderIdOf("dhcardother1"),
            operationType: "CARD_VERIFICATION",
            operationResult: "AUTHORIZED",
            amount: "0",
          },
        ],
      } satisfies NexiOrder,
    },
    {
      name: "a payment authorization",
      order: {
        orderId,
        operations: [
          {
            orderId,
            operationType: "AUTHORIZATION",
            operationResult: "AUTHORIZED",
            amount: "0",
          },
        ],
      } satisfies NexiOrder,
    },
  ])("$name doesn't authorize the enrollment", ({ order }) => {
    expect(
      evaluateEnrollmentOrder(order, startedAt, at({ minutes: 1 }))
    ).toEqual({ kind: "unresolved" });
    expect(evaluateEnrollmentOrder(order, startedAt, at({ hours: 2 }))).toEqual(
      {
        kind: "settled",
        state: "failed",
        failureCode: "enrollment.unresolved",
      }
    );
  });

  test.each(["CANCELED", "CANCELLED", "VOIDED"])(
    "a %p verification settles the enrollment cancelled",
    (result) => {
      expect(
        evaluateEnrollmentOrder(
          verificationOrder(orderId, result),
          startedAt,
          at({ minutes: 1 })
        )
      ).toEqual({
        kind: "settled",
        state: "cancelled",
        failureCode: "enrollment.provider_cancelled",
      });
    }
  );

  test.each([
    "DECLINED",
    "DENIED",
    "DENIED_BY_RISK",
    "THREEDS_FAILED",
    "FAILED",
    "EXPIRED",
    "TIMEOUT",
    "TIMED_OUT",
  ])("a %p verification settles the enrollment failed", (result) => {
    expect(
      evaluateEnrollmentOrder(
        verificationOrder(orderId, result),
        startedAt,
        at({ minutes: 1 })
      )
    ).toEqual({
      kind: "settled",
      state: "failed",
      failureCode: "enrollment.provider_failed",
    });
  });

  test.each([
    { name: "an order without operations", order: { orderId, operations: [] } },
    { name: "an order Nexi doesn't know", order: null },
  ])(
    "$name stays unresolved for 30 minutes, then is abandoned",
    ({ order }) => {
      expect(
        evaluateEnrollmentOrder(order, startedAt, at({ minutes: 29 }))
      ).toEqual({ kind: "unresolved" });
      expect(
        evaluateEnrollmentOrder(order, startedAt, at({ minutes: 30 }))
      ).toEqual({
        kind: "settled",
        state: "failed",
        failureCode: "enrollment.abandoned",
      });
    }
  );

  test.each([
    {
      name: "a verification without an outcome",
      order: verificationOrder(orderId, "PENDING"),
    },
    {
      name: "an authorized amount without operations",
      order: { orderId, authorizedAmount: "100", operations: [] },
    },
  ])("$name stays unresolved until 2 hours have passed", ({ order }) => {
    expect(
      evaluateEnrollmentOrder(order, startedAt, at({ minutes: 119 }))
    ).toEqual({ kind: "unresolved" });
    expect(evaluateEnrollmentOrder(order, startedAt, at({ hours: 2 }))).toEqual(
      {
        kind: "settled",
        state: "failed",
        failureCode: "enrollment.unresolved",
      }
    );
  });

  test("the resolution window ends exactly 2 hours after the start", () => {
    expect(
      isPastEnrollmentResolutionWindow(startedAt, at({ minutes: 119 }))
    ).toBe(false);
    expect(isPastEnrollmentResolutionWindow(startedAt, at({ hours: 2 }))).toBe(
      true
    );
  });
});

// --- startEnrollment -------------------------------------------------------

describe("SavedCardService.startEnrollment", () => {
  test("a rejected verification keeps Nexi's code and invalid field in censored API logs", async () => {
    const requests: unknown[] = [];
    const provider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        requests.push(await request.json());
        return Response.json(
          {
            message: "private-message-marker",
            errors: [
              { code: "GW0001", description: "order.customerId is not valid" },
              {
                code: "private-code-marker",
                description: "private-detail-marker",
              },
            ],
          },
          { status: 400 }
        );
      },
    });
    try {
      const harness = makeHarness(
        {
          WORKSPACE_DEPLOYMENT_STAGE: "production",
          NEXI_API_ORIGIN: provider.url.origin,
        },
        WorkspaceNexiLayer
      );
      const failure = await harness.failure((service) =>
        service.startEnrollment(accountId, locale, undefined, "native-app")
      );
      expect(failure).toMatchObject({
        _tag: "SavedCardError",
        code: "card_failed",
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        order: { amount: "0", currency: "CZK" },
        paymentSession: {
          actionType: "VERIFY",
          language: "CZE",
          recurrence: { action: "CONTRACT_CREATION", contractType: "CIT" },
        },
      });
      expect(harness.repository.writes).toEqual([]);
      const record = harness.records.find(
        (entry) => entry.event === "nexi_hosted_payment_page_request_failed"
      );
      expect(record?.details).toMatchObject([
        {
          error: {
            statusCode: 400,
            errorCode: "GW0001",
            reason: "invalid.order.customerId",
            message: "[REDACTED]",
            cause: "[REDACTED]",
          },
        },
      ]);
      const output = JSON.stringify(harness.records);
      expect(output).not.toContain("private-");
      expect(output).not.toContain(customerReference);
      expect(output).not.toContain("synthetic-nexi-key");
    } finally {
      await provider.stop(true);
    }
  });

  test("opens a zero-amount verification bound to the account's customer reference", async () => {
    const harness = makeHarness();

    const { hostedPage, orderId } = await harness.run((service) =>
      service.startEnrollment(accountId, locale)
    );

    const [input] = harness.nexi.calls.createHostedPaymentPage;
    if (!input) throw new Error("No hosted page was requested");
    expect(hostedPage).toBe(`https://hpp.nexi.test/${input.orderId}`);
    expect(orderId).toBe(input.orderId);
    expect(input).toMatchObject({
      amount: "0",
      currency: "CZK",
      locale,
      resultUrl: `${callbackOrigin}/${locale}/account/billing/cards/return/${input.orderId}`,
      cancelUrl: `${callbackOrigin}/${locale}/account/billing/cards/cancel/${input.orderId}`,
      notificationUrl: `${callbackOrigin}/api/webhooks/nexi/cards`,
      contract: {
        action: "CONTRACT_CREATION",
        customerReference,
        contractType: "CIT",
      },
    });
    expect(input.customer).toBeUndefined();
    expect(harness.sections.entries).toEqual([
      { accountId, recheck: "active" },
    ]);
    expect(harness.sections.held).toBe(0);
  });

  test("targets native app returns without changing Nexi's notification URL", async () => {
    const harness = makeHarness();
    await harness.run((service) =>
      service.startEnrollment(accountId, locale, undefined, "native-app")
    );
    const [input] = harness.nexi.calls.createHostedPaymentPage;
    if (!input) throw new Error("No hosted page was requested");
    expect(input.resultUrl).toContain("?returnTarget=native-app");
    expect(input.cancelUrl).toContain("?returnTarget=native-app");
    expect(input.notificationUrl).toBe(
      `${callbackOrigin}/api/webhooks/nexi/cards`
    );
  });

  test("stores the enrollment after Nexi returns the page, with a digest of the token only", async () => {
    const harness = makeHarness();

    await harness.run((service) => service.startEnrollment(accountId, locale));

    const [input] = harness.nexi.calls.createHostedPaymentPage;
    const [token] = harness.nexi.issuedTokens;
    if (!input?.contract || !token) {
      throw new Error("No enrollment page was requested");
    }
    expect(harness.nexi.calls.sequence).toEqual(["createHostedPaymentPage"]);
    expect(harness.repository.writes).toEqual(["createEnrollment"]);
    expect(harness.repository.enrollments).toEqual([
      expect.objectContaining({
        customerAccountId: accountId,
        orderId: input.orderId,
        providerCustomerId: customerReference,
        providerContractId: input.contract.contractId,
        securityTokenDigest: sha256Hex(token),
        state: "pending",
      }),
    ]);
    expect(JSON.stringify(harness.repository)).not.toContain(token);
  });

  test("verifies in the sandbox override currency outside production", async () => {
    const harness = makeHarness({
      NEXI_API_ORIGIN: "https://xpaysandbox.nexigroup.com",
      NEXI_CHECKOUT_CURRENCY_OVERRIDE: "EUR",
    });

    await harness.run((service) => service.startEnrollment(accountId, locale));

    expect(harness.nexi.calls.createHostedPaymentPage).toEqual([
      expect.objectContaining({ amount: "0", currency: "EUR" }),
    ]);
  });

  test("every start uses a fresh order and contract and leaves earlier enrollments pending", async () => {
    const harness = makeHarness();

    await harness.run((service) => service.startEnrollment(accountId, locale));
    await harness.run((service) => service.startEnrollment(accountId, locale));

    const [first, second] = harness.repository.enrollments;
    expect(harness.repository.enrollments).toHaveLength(2);
    expect(first?.orderId).not.toBe(second?.orderId);
    expect(first?.providerContractId).not.toBe(second?.providerContractId);
    expect(first?.securityTokenDigest).not.toBe(second?.securityTokenDigest);
    expect(harness.repository.enrollments.map((row) => row.state)).toEqual([
      "pending",
      "pending",
    ]);
  });

  test.each([400, 403, 422])(
    "a hosted page Nexi refuses with %p is card_failed and stores nothing",
    async (statusCode) => {
      const harness = makeHarness();
      harness.nexi.hostedPageFailure = nexiStatus(statusCode);

      const error = await harness.failure((service) =>
        service.startEnrollment(accountId, locale)
      );

      expect(error).toMatchObject({
        _tag: "SavedCardError",
        code: "card_failed",
      });
      expect(harness.nexi.calls.createHostedPaymentPage).toHaveLength(1);
      expect(harness.repository.enrollments).toEqual([]);
    }
  );

  test.each([
    { name: "a 503", failure: () => nexiStatus(503) },
    { name: "a 429", failure: () => nexiStatus(429) },
    { name: "a 409", failure: () => nexiStatus(409) },
    {
      name: "a response without status",
      failure: () =>
        new ExternalAPIError({ service: "nexi", operation: "synthetic" }),
    },
    { name: "a network failure", failure: nexiNetworkFailure },
  ])(
    "$name is unavailable, never retried, and stores nothing",
    async ({ failure }) => {
      const harness = makeHarness();
      harness.nexi.hostedPageFailure = failure();

      const error = await harness.failure((service) =>
        service.startEnrollment(accountId, locale)
      );

      expect(error).toMatchObject({
        _tag: "SavedCardError",
        code: "unavailable",
      });
      expect(harness.nexi.calls.createHostedPaymentPage).toHaveLength(1);
      expect(harness.repository.enrollments).toEqual([]);
    }
  );

  test("eight recent pending enrollments stop a new start before Nexi", async () => {
    const harness = makeHarness();
    for (let minute = 1; minute <= 8; minute += 1) {
      seedEnrollment(harness.repository, { startedMinutesAgo: minute });
    }

    const error = await harness.failure((service) =>
      service.startEnrollment(accountId, locale)
    );

    expect(error).toMatchObject({
      _tag: "SavedCardError",
      code: "enrollment_limit",
    });
    expectNoSideEffects(harness);
    expect(harness.repository.enrollments).toHaveLength(8);
  });

  test("seven recent pending enrollments still allow a start", async () => {
    const harness = makeHarness();
    for (let minute = 1; minute <= 7; minute += 1) {
      seedEnrollment(harness.repository, { startedMinutesAgo: minute });
    }

    await harness.run((service) => service.startEnrollment(accountId, locale));

    expect(harness.repository.enrollments).toHaveLength(8);
  });

  test("an enrollment that can't be stored fails unavailable", async () => {
    const harness = makeHarness();
    harness.repository.failing.add("createEnrollment");

    const error = await harness.failure((service) =>
      service.startEnrollment(accountId, locale)
    );

    expect(error).toMatchObject({
      _tag: "SavedCardError",
      code: "unavailable",
    });
  });
});

describe("SavedCardService.startEnrollmentOnce", () => {
  const passId = orderIdSchema.make(crypto.randomUUID());
  const prior = contractIdOf("urprevious");
  const withRenewal = () => {
    const harness = makeHarness();
    harness.repository.renewal = prior;
    harness.nexi.contracts = [
      cardContract(prior, { contractType: "MIT_SCHEDULED" }),
    ];
    return harness;
  };

  test("a repeated request fails without a second page, whatever became of the first", async () => {
    for (const state of ["pending", "cancelled", "confirmed"] as const) {
      const harness = withRenewal();
      for (const renewal of [undefined, passId]) {
        const requestId = crypto.randomUUID();
        const start = (service: SavedCardService["Service"]) =>
          service.startEnrollmentOnce(accountId, locale, requestId, renewal);
        const { orderId } = await harness.run(start);
        const enrollment = harness.repository.enrollments.at(-1);
        if (!enrollment) throw new Error("No enrollment was stored");
        expect(enrollment.orderId).toBe(orderId);
        enrollment.state = state;
        const before = harness.repository.enrollments.length;

        expect(await harness.failure(start)).toMatchObject({
          _tag: "SavedCardEnrollmentRepeatedError",
        });
        expect(harness.repository.enrollments).toHaveLength(before);
        expect(harness.nexi.calls.createHostedPaymentPage).toHaveLength(before);
      }
    }
  });

  test("a repeated request reads as repeated at the limit it reached itself", async () => {
    const harness = makeHarness();
    for (let started = 0; started < 7; started += 1) {
      seedEnrollment(harness.repository);
    }
    const start = (service: SavedCardService["Service"]) =>
      service.startEnrollmentOnce(accountId, locale, "one-request");
    await harness.run(start);
    expect(await harness.failure(start)).toMatchObject({
      _tag: "SavedCardEnrollmentRepeatedError",
    });
  });

  test("another request, account or pass opens its own verification", async () => {
    const harness = withRenewal();
    const otherPass = orderIdSchema.make(crypto.randomUUID());
    await harness.run((service) =>
      Effect.all([
        service.startEnrollmentOnce(accountId, locale, "first"),
        service.startEnrollmentOnce(accountId, locale, "second"),
        service.startEnrollmentOnce(otherAccountId, locale, "first"),
        service.startEnrollmentOnce(accountId, locale, "first", passId),
        service.startEnrollmentOnce(accountId, locale, "first", otherPass),
      ])
    );
    const orders = harness.repository.enrollments.map(({ orderId }) => orderId);
    expect(new Set(orders).size).toBe(5);
  });

  describe.each([
    { start: "a new card", renewal: undefined },
    { start: "a renewal card replacement", renewal: passId },
  ])("$start whose start went wrong", ({ renewal }) => {
    const startOf =
      (requestId: string) => (service: SavedCardService["Service"]) =>
        service.startEnrollmentOnce(accountId, locale, requestId, renewal);
    const start = startOf("one-request");
    const created = (harness: Harness) =>
      harness.nexi.calls.createHostedPaymentPage.map(({ orderId }) => orderId);

    test("asks Nexi about its order before creating it", async () => {
      const harness = withRenewal();
      const { orderId } = await harness.run(start);
      const { sequence } = harness.nexi.calls;
      expect(sequence).toContain(`getOrder:${orderId}`);
      expect(sequence.at(-1)).toBe("createHostedPaymentPage");
    });

    test.each([
      {
        loss: "couldn't be stored",
        lose: (harness: Harness) => {
          harness.repository.failing.add("createEnrollment");
          return () => harness.repository.failing.clear();
        },
      },
      ...[nexiNetworkFailure(), nexiStatus(502)].map((failure) => ({
        loss: `was answered with ${failure._tag}`,
        lose: (harness: Harness) => {
          harness.nexi.hostedPageAnswerLost = failure;
          return () => {
            harness.nexi.hostedPageAnswerLost = undefined;
          };
        },
      })),
    ])("never creates again when the created order $loss", async ({ lose }) => {
      const harness = withRenewal();
      const recover = lose(harness);
      expect(await harness.failure(start)).toMatchObject({
        code: "unavailable",
      });
      recover();

      for (const _attempt of [1, 2]) {
        expect(await harness.failure(start)).toMatchObject({
          _tag: "SavedCardEnrollmentRepeatedError",
        });
      }
      expect(created(harness)).toHaveLength(1);
      expect(harness.repository.enrollments).toEqual([]);

      // A new request is the customer's way out.
      const { orderId } = await harness.run(startOf("another-request"));
      expect(created(harness)).toHaveLength(2);
      expect(harness.repository.enrollments.map((row) => row.orderId)).toEqual([
        orderId,
      ]);
    });

    test("creates the same order once Nexi says it has none", async () => {
      const harness = withRenewal();
      harness.nexi.hostedPageFailure = nexiNetworkFailure();
      expect(await harness.failure(start)).toMatchObject({
        code: "unavailable",
      });
      harness.nexi.hostedPageFailure = undefined;
      const { orderId } = await harness.run(start);
      expect(created(harness)).toEqual([orderId, orderId]);
      expect(harness.repository.enrollments).toHaveLength(1);
    });

    test("creates nothing while Nexi doesn't say, and may try again", async () => {
      const harness = withRenewal();
      const { orderId } = await harness.run(start);
      harness.repository.enrollments.length = 0;
      for (const failure of [
        nexiNetworkFailure(),
        nexiStatus(500),
        nexiStatus(401),
      ]) {
        harness.nexi.orders.set(orderId, failure);
        expect(await harness.failure(start)).toMatchObject({
          _tag: "SavedCardError",
          code: "unavailable",
        });
      }
      expect(created(harness)).toHaveLength(1);

      harness.nexi.orders.delete(orderId);
      await harness.run(start);
      expect(created(harness)).toEqual([orderId, orderId]);
    });

    test("creates nothing when Nexi takes too long to say", async () => {
      const harness = withRenewal();
      harness.nexi.beforeOrderRead = Effect.never;
      const failure = await Effect.runPromise(
        Effect.gen(function* () {
          const call = yield* Effect.forkChild(
            harness.provide(
              Effect.flip(Effect.flatMap(SavedCardService, start))
            )
          );
          yield* TestClock.adjust("30 seconds");
          return yield* Fiber.join(call);
        }).pipe(Effect.provide(TestClock.layer()))
      );
      expect(failure).toMatchObject({ code: "unavailable" });
      expect(created(harness)).toEqual([]);
    });
  });
});

describe("Unlimited card replacement", () => {
  const passId = orderIdSchema.make(crypto.randomUUID());
  const prior = contractIdOf("urprevious");
  const setup = async () => {
    const harness = makeHarness();
    harness.repository.renewal = prior;
    harness.nexi.contracts = [
      cardContract(prior, { contractType: "MIT_SCHEDULED" }),
    ];
    await harness.run((s) => s.startEnrollment(accountId, locale, passId));
    const page = harness.nexi.calls.createHostedPaymentPage[0];
    const scheduled = page?.scheduledContractEnrollment;
    if (!page || !scheduled) throw new Error("Missing scheduled verification");
    expect(page.amount).toBe("0");
    expect(scheduled.contractId).not.toBe(prior);
    expect(scheduled).toMatchObject({
      purpose: "replacement",
      customerReference,
      contractFrequencyDays: 30,
    });
    expect(harness.repository.renewal).toBe(prior);
    return { harness, orderId: page.orderId, contractId: scheduled.contractId };
  };
  test("requires an owned eligible mandate before opening Nexi", async () => {
    const h = makeHarness();
    expect(
      await h.failure((s) => s.startEnrollment(otherAccountId, locale, passId))
    ).toMatchObject({ code: "unavailable" });
    expectNoSideEffects(h);
  });
  test("keeps the previous card until zero verification and a matching scheduled contract, then switches once", async () => {
    const { harness: h, orderId, contractId } = await setup();
    h.nexi.orders.set(orderId, verificationOrder(orderId, "AUTHORIZED"));
    h.nexi.contracts.push(cardContract(contractId));
    const verify = () => h.run((s) => s.verifyEnrollment(accountId, orderId));
    expect(await verify()).toBe("pending");
    expect(h.repository.renewal).toBe(prior);
    h.nexi.contracts[1] = cardContract(contractId, {
      contractType: "MIT_SCHEDULED",
    });
    expect(await verify()).toBe("confirmed");
    expect(await verify()).toBe("confirmed");
    expect(h.repository.renewal).toBe(contractId);
    expect(h.repository.contracts).toEqual([]);
    expect(h.nexi.calls.deactivateContract).toEqual([prior]);
  });
  test("a failed verification leaves the previous mandate intact", async () => {
    const { harness: h, orderId } = await setup();
    h.nexi.orders.set(orderId, verificationOrder(orderId, "FAILED"));
    expect(await h.run((s) => s.verifyEnrollment(accountId, orderId))).toBe(
      "failed"
    );
    expect(h.repository.renewal).toBe(prior);
    expect(h.nexi.calls.deactivateContract).toEqual([]);
  });
  test("a cancelled change cannot switch the card on a late callback", async () => {
    const { harness: h, orderId, contractId } = await setup();
    expect(await h.run((s) => s.cancelEnrollment(accountId, orderId))).toBe(
      "cancelled"
    );
    h.nexi.contracts.push(
      cardContract(contractId, { contractType: "MIT_SCHEDULED" })
    );
    h.nexi.orders.set(orderId, verificationOrder(orderId, "AUTHORIZED"));
    expect(await h.run((s) => s.verifyEnrollment(accountId, orderId))).toBe(
      "cancelled"
    );
    expect(h.repository.renewal).toBe(prior);
    expect(h.nexi.calls.deactivateContract).toEqual([contractId]);
  });
  test("stopping renewal during verification retires the unused replacement", async () => {
    const { harness: h, orderId, contractId } = await setup();
    h.repository.renewal = undefined;
    h.nexi.contracts.push(
      cardContract(contractId, { contractType: "MIT_SCHEDULED" })
    );
    h.nexi.orders.set(orderId, verificationOrder(orderId, "AUTHORIZED"));
    expect(await h.run((s) => s.verifyEnrollment(accountId, orderId))).toBe(
      "failed"
    );
    expect(h.nexi.calls.deactivateContract).toEqual([contractId]);
  });
});

// --- Account section ---------------------------------------------------------

describe("SavedCardService customer operations", () => {
  const token = "synthetic-section-token";
  type SectionOperation = (
    service: SavedCardService["Service"],
    orderId: NexiOrderId,
    contractId: NexiContractId
  ) => Effect.Effect<unknown, unknown>;
  const operations: { name: string; run: SectionOperation }[] = [
    {
      name: "startEnrollment",
      run: (service) => service.startEnrollment(accountId, locale),
    },
    {
      name: "verifyEnrollment",
      run: (service, orderId) => service.verifyEnrollment(accountId, orderId),
    },
    {
      name: "cancelEnrollment",
      run: (service, orderId) => service.cancelEnrollment(accountId, orderId),
    },
    {
      name: "reconcileEnrollmentByOrderId",
      run: (service, orderId) =>
        service.reconcileEnrollmentByOrderId(orderId, token),
    },
    { name: "listCards", run: (service) => service.listCards(accountId) },
    {
      name: "removeCard",
      run: (service, _orderId, contractId) =>
        service.removeCard(accountId, contractId),
    },
  ];

  test.each(operations)(
    "$name runs in the active account section and a deletion-marked account reaches no provider",
    async ({ run }) => {
      const harness = makeHarness();
      const enrollment = seedEnrollment(harness.repository, { token });
      const contract = seedContract(
        harness.repository,
        contractIdOf("dhsection1")
      );
      harness.sections.deletionMarked.add(accountId);

      const error = await harness.failure((service) =>
        run(service, enrollment.orderId, contract.providerContractId)
      );

      expect(error).toMatchObject({
        _tag: "CustomerAccountAccessError",
        linkReason: "deletion-requested",
      });
      expect(harness.sections.entries).toEqual([
        { accountId, recheck: "active" },
      ]);
      expectNoSideEffects(harness);
    }
  );
});

// --- verifyEnrollment / cancelEnrollment ---------------------------------------

describe("SavedCardService.verifyEnrollment and cancelEnrollment", () => {
  const returnRoutes = [
    {
      name: "verifyEnrollment",
      run: (
        service: SavedCardService["Service"],
        account: CustomerAccountId,
        orderId: NexiOrderId
      ) => service.verifyEnrollment(account, orderId),
    },
    {
      name: "cancelEnrollment",
      run: (
        service: SavedCardService["Service"],
        account: CustomerAccountId,
        orderId: NexiOrderId
      ) => service.cancelEnrollment(account, orderId),
    },
  ];

  test.each(returnRoutes)(
    "$name reads another account's order as not_found without reaching Nexi",
    async ({ run }) => {
      const harness = makeHarness();
      const enrollment = seedEnrollment(harness.repository, {
        customerAccountId: otherAccountId,
        providerCustomerId: getSavedCardCustomerReference(otherAccountId),
      });

      expect(
        await harness.run((service) =>
          run(service, accountId, enrollment.orderId)
        )
      ).toBe("not_found");
      expect(
        await harness.run((service) =>
          run(service, accountId, orderIdOf("dhcardunknown1"))
        )
      ).toBe("not_found");
      expectNoSideEffects(harness);
      expect(enrollmentOf(harness.repository, enrollment.orderId)?.state).toBe(
        "pending"
      );
    }
  );

  test.each(returnRoutes)(
    "$name reads a confirmed enrollment without reaching Nexi",
    async ({ run }) => {
      const harness = makeHarness();
      const enrollment = seedEnrollment(harness.repository, {
        state: "confirmed",
      });

      expect(
        await harness.run((service) =>
          run(service, accountId, enrollment.orderId)
        )
      ).toBe("confirmed");
      expectNoSideEffects(harness);
    }
  );

  test("an order Nexi answers for another order id is unavailable and changes nothing", async () => {
    const harness = makeHarness();
    const enrollment = seedEnrollment(harness.repository);
    harness.nexi.orders.set(
      enrollment.orderId,
      verificationOrder(orderIdOf("dhcardanother1"), "AUTHORIZED")
    );
    harness.nexi.contracts = [cardContract(enrollment.providerContractId)];

    const error = await harness.failure((service) =>
      service.verifyEnrollment(accountId, enrollment.orderId)
    );

    expect(error).toMatchObject({
      _tag: "SavedCardError",
      code: "unavailable",
    });
    expect(harness.repository.writes).toEqual([]);
    expect(enrollmentOf(harness.repository, enrollment.orderId)?.state).toBe(
      "pending"
    );
    expect(
      contractOf(harness.repository, enrollment.providerContractId)
    ).toBeUndefined();
  });

  test.each(["pending", "failed", "cancelled"] as const)(
    "an authorized verification whose CIT contract Nexi lists confirms a %p enrollment",
    async (state) => {
      const harness = makeHarness();
      const enrollment = seedEnrollment(harness.repository, {
        state,
        failureCode:
          state === "pending" ? null : `enrollment.provider_${state}`,
      });
      harness.nexi.orders.set(
        enrollment.orderId,
        verificationOrder(enrollment.orderId, "AUTHORIZED")
      );
      harness.nexi.contracts = [
        cardContract(enrollment.providerContractId, {
          circuit: "VISA",
          maskedInstrumentSuffix: "4242",
        }),
      ];

      expect(
        await harness.run((service) =>
          service.verifyEnrollment(accountId, enrollment.orderId)
        )
      ).toBe("confirmed");

      expect(harness.nexi.calls.getOrder).toEqual([enrollment.orderId]);
      expect(harness.nexi.calls.listCustomerContracts).toEqual([
        customerReference,
      ]);
      expect(
        enrollmentOf(harness.repository, enrollment.orderId)
      ).toMatchObject({ state: "confirmed", failureCode: null });
      expect(
        contractOf(harness.repository, enrollment.providerContractId)
      ).toMatchObject({
        customerAccountId: accountId,
        providerCustomerId: customerReference,
        state: "active",
        displayCircuit: "VISA",
        displaySuffix: "4242",
      });
    }
  );

  test("an authorized verification without a listed CIT contract stays pending for 2 hours", async () => {
    const harness = makeHarness();
    const young = seedEnrollment(harness.repository, { startedMinutesAgo: 60 });
    harness.nexi.orders.set(
      young.orderId,
      verificationOrder(young.orderId, "AUTHORIZED")
    );
    harness.nexi.contracts = [
      cardContract(young.providerContractId, {
        contractType: "MIT_UNSCHEDULED",
      }),
    ];

    expect(
      await harness.run((service) =>
        service.verifyEnrollment(accountId, young.orderId)
      )
    ).toBe("pending");
    expect(harness.repository.writes).toEqual([]);
    expect(harness.repository.contracts).toEqual([]);
  });

  test("an authorized verification still unlisted after 2 hours settles failed", async () => {
    const harness = makeHarness();
    const old = seedEnrollment(harness.repository, { startedMinutesAgo: 121 });
    harness.nexi.orders.set(
      old.orderId,
      verificationOrder(old.orderId, "AUTHORIZED")
    );

    expect(
      await harness.run((service) =>
        service.verifyEnrollment(accountId, old.orderId)
      )
    ).toBe("failed");
    expect(enrollmentOf(harness.repository, old.orderId)).toMatchObject({
      state: "failed",
      failureCode: "enrollment.unresolved",
    });
    expect(harness.repository.contracts).toEqual([]);
  });

  test.each([
    {
      result: "DECLINED",
      outcome: "failed",
      failureCode: "enrollment.provider_failed",
    },
    {
      result: "CANCELED",
      outcome: "cancelled",
      failureCode: "enrollment.provider_cancelled",
    },
  ])(
    "a $result verification closes a pending enrollment $outcome",
    async ({ result, outcome, failureCode }) => {
      const harness = makeHarness();
      const enrollment = seedEnrollment(harness.repository);
      harness.nexi.orders.set(
        enrollment.orderId,
        verificationOrder(enrollment.orderId, result)
      );

      expect(
        await harness.run((service) =>
          service.verifyEnrollment(accountId, enrollment.orderId)
        )
      ).toBe(outcome);
      expect(
        enrollmentOf(harness.repository, enrollment.orderId)
      ).toMatchObject({ state: outcome, failureCode });
    }
  );

  test("a settled verdict leaves an already failed enrollment as it was", async () => {
    const harness = makeHarness();
    const enrollment = seedEnrollment(harness.repository, {
      state: "failed",
      failureCode: "enrollment.abandoned",
    });
    harness.nexi.orders.set(
      enrollment.orderId,
      verificationOrder(enrollment.orderId, "CANCELED")
    );

    expect(
      await harness.run((service) =>
        service.verifyEnrollment(accountId, enrollment.orderId)
      )
    ).toBe("failed");
    expect(harness.repository.writes).toEqual([]);
  });

  test.each([
    {
      name: "a failed order read",
      arrange: (nexi: NexiState, orderId: NexiOrderId) => {
        nexi.orders.set(orderId, nexiStatus(503));
      },
    },
    {
      name: "a failed contract listing",
      arrange: (nexi: NexiState, orderId: NexiOrderId) => {
        nexi.orders.set(orderId, verificationOrder(orderId, "AUTHORIZED"));
        nexi.listFailure = nexiNetworkFailure();
      },
    },
    {
      name: "an order Nexi reports under another id",
      arrange: (nexi: NexiState, orderId: NexiOrderId) => {
        nexi.orders.set(
          orderId,
          verificationOrder(orderIdOf("dhcardswapped1"), "DECLINED")
        );
      },
    },
  ])("$name fails unavailable and changes nothing", async ({ arrange }) => {
    const harness = makeHarness();
    const enrollment = seedEnrollment(harness.repository, {
      startedMinutesAgo: 180,
    });
    arrange(harness.nexi, enrollment.orderId);

    const error = await harness.failure((service) =>
      service.verifyEnrollment(accountId, enrollment.orderId)
    );

    expect(error).toMatchObject({
      _tag: "SavedCardError",
      code: "unavailable",
    });
    expect(harness.repository.writes).toEqual([]);
    expect(harness.sections.held).toBe(0);
  });

  test("cancelling reads a pending enrollment as cancelled but leaves it pending", async () => {
    const harness = makeHarness();
    const enrollment = seedEnrollment(harness.repository);

    expect(
      await harness.run((service) =>
        service.cancelEnrollment(accountId, enrollment.orderId)
      )
    ).toBe("cancelled");
    expect(harness.nexi.calls.getOrder).toEqual([enrollment.orderId]);
    expect(harness.repository.writes).toEqual([]);
    expect(enrollmentOf(harness.repository, enrollment.orderId)?.state).toBe(
      "pending"
    );
  });

  test("cancelling still confirms an enrollment Nexi authorized", async () => {
    const harness = makeHarness();
    const enrollment = seedEnrollment(harness.repository);
    harness.nexi.orders.set(
      enrollment.orderId,
      verificationOrder(enrollment.orderId, "EXECUTED")
    );
    harness.nexi.contracts = [cardContract(enrollment.providerContractId)];

    expect(
      await harness.run((service) =>
        service.cancelEnrollment(accountId, enrollment.orderId)
      )
    ).toBe("confirmed");
    expect(enrollmentOf(harness.repository, enrollment.orderId)?.state).toBe(
      "confirmed"
    );
  });
});

// --- reconcileEnrollmentByOrderId ----------------------------------------------

describe("SavedCardService.reconcileEnrollmentByOrderId", () => {
  const token = "synthetic-notification-token";

  test.each([
    { name: "a missing token", presented: undefined },
    { name: "an empty token", presented: "" },
    { name: "another token", presented: "synthetic-other-token" },
  ])(
    "$name reads not_found before any write, section, or Nexi call",
    async ({ presented }) => {
      const harness = makeHarness();
      const enrollment = seedEnrollment(harness.repository, { token });

      expect(
        await harness.run((service) =>
          service.reconcileEnrollmentByOrderId(enrollment.orderId, presented)
        )
      ).toBe("not_found");
      expectNoSideEffects(harness);
      expect(harness.sections.entries).toEqual([]);
    }
  );

  test("an unknown order reads not_found", async () => {
    const harness = makeHarness();

    expect(
      await harness.run((service) =>
        service.reconcileEnrollmentByOrderId(orderIdOf("dhcardunknown2"), token)
      )
    ).toBe("not_found");
    expectNoSideEffects(harness);
  });

  test("the matching token reconciles the enrollment in its account's section", async () => {
    const harness = makeHarness();
    const enrollment = seedEnrollment(harness.repository, { token });
    harness.nexi.orders.set(
      enrollment.orderId,
      verificationOrder(enrollment.orderId, "AUTHORIZED")
    );
    harness.nexi.contracts = [cardContract(enrollment.providerContractId)];

    expect(
      await harness.run((service) =>
        service.reconcileEnrollmentByOrderId(enrollment.orderId, token)
      )
    ).toBe("confirmed");
    expect(harness.sections.entries).toEqual([
      { accountId, recheck: "active" },
    ]);
    expect(enrollmentOf(harness.repository, enrollment.orderId)?.state).toBe(
      "confirmed"
    );
    expect(
      contractOf(harness.repository, enrollment.providerContractId)?.state
    ).toBe("active");
  });
});

// --- Privacy -------------------------------------------------------------------

describe("SavedCardService security token privacy", () => {
  test("no log line or stored value carries the hosted page's security token", async () => {
    const harness = makeHarness();

    await harness.run((service) => service.startEnrollment(accountId, locale));
    const [input] = harness.nexi.calls.createHostedPaymentPage;
    const [token] = harness.nexi.issuedTokens;
    const contractId = input?.contract?.contractId;
    if (!input || !token || !contractId) {
      throw new Error("No enrollment page was requested");
    }
    harness.nexi.orders.set(
      input.orderId,
      verificationOrder(input.orderId, "AUTHORIZED")
    );
    harness.nexi.contracts = [cardContract(contractId)];
    harness.nexi.deactivation.set(contractId, { failure: nexiStatus(503) });

    expect(
      await harness.run((service) =>
        service.reconcileEnrollmentByOrderId(input.orderId, token)
      )
    ).toBe("confirmed");
    await harness.run((service) =>
      service.reconcileEnrollmentByOrderId(input.orderId, `${token}-other`)
    );
    await harness.run((service) => service.removeCard(accountId, contractId));

    expect(harness.logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(harness.logs)).not.toContain(token);
    expect(JSON.stringify(harness.repository)).not.toContain(token);
  });
});
