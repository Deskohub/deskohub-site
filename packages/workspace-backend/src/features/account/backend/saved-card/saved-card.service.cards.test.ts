import { describe, expect, test } from "bun:test";
import type { NexiOrderId } from "@deskohub/nexi";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { SavedCardService } from "./saved-card.service";
import {
  accountId,
  cardContract,
  contractIdOf,
  contractOf,
  customerReference,
  enrollmentOf,
  expectNoSideEffects,
  type Harness,
  makeHarness,
  type NexiState,
  nexiNetworkFailure,
  nexiStatus,
  otherAccountId,
  type RepositoryState,
  seedContract,
  seedEnrollment,
  verificationOrder,
} from "./saved-card.service.test-utils";
import { getSavedCardCustomerReference } from "./saved-card-customer-reference";

// --- listCards -----------------------------------------------------------------

describe("SavedCardService.listCards", () => {
  test("an account without pending enrollments or cards reads empty without a lock or Nexi", async () => {
    const harness = makeHarness();
    seedEnrollment(harness.repository, {
      state: "failed",
      failureCode: "enrollment.abandoned",
      startedMinutesAgo: 5,
    });
    seedEnrollment(harness.repository, {
      state: "cancelled",
      failureCode: "enrollment.provider_cancelled",
    });

    expect(
      await harness.run((service) => service.listCards(accountId))
    ).toEqual([]);
    expect(harness.sections.entries).toEqual([]);
    expectNoSideEffects(harness);
  });

  test("shows only stored cards Nexi lists as CIT, with masked facts, and drops the rest", async () => {
    const harness = makeHarness();
    const shown = contractIdOf("dhshown1");
    const bare = contractIdOf("dhbare1");
    const stale = contractIdOf("dhstale1");
    const merchantInitiated = contractIdOf("dhmit1");
    const unknown = contractIdOf("dhunknown1");
    for (const contractId of [shown, bare, stale, merchantInitiated]) {
      seedContract(harness.repository, contractId);
    }
    harness.nexi.contracts = [
      cardContract(shown, { circuit: "VISA", maskedInstrumentSuffix: "1234" }),
      cardContract(bare),
      cardContract(merchantInitiated, { contractType: "MIT_SCHEDULED" }),
      cardContract(unknown, { circuit: "MC", maskedInstrumentSuffix: "5678" }),
    ];

    const cards = await harness.run((service) => service.listCards(accountId));

    expect(cards).toStrictEqual([
      { contractId: bare },
      { contractId: shown, circuit: "VISA", suffix: "1234" },
    ]);
    expect(contractOf(harness.repository, stale)?.state).toBe("removed");
    expect(contractOf(harness.repository, merchantInitiated)?.state).toBe(
      "removed"
    );
    expect(contractOf(harness.repository, unknown)).toBeUndefined();
    expect(harness.nexi.calls.listCustomerContracts).toEqual([
      customerReference,
    ]);
    expect(harness.sections.entries).toEqual([
      { accountId, recheck: "active" },
    ]);
    expect(harness.sections.held).toBe(0);
  });

  test("a pending enrollment Nexi completed shows its card", async () => {
    const harness = makeHarness();
    const enrollment = seedEnrollment(harness.repository);
    harness.nexi.orders.set(
      enrollment.orderId,
      verificationOrder(enrollment.orderId, "AUTHORIZED")
    );
    harness.nexi.contracts = [
      cardContract(enrollment.providerContractId, {
        circuit: "MC",
        maskedInstrumentSuffix: "9876",
      }),
    ];

    expect(
      await harness.run((service) => service.listCards(accountId))
    ).toStrictEqual([
      {
        contractId: enrollment.providerContractId,
        circuit: "MC",
        suffix: "9876",
      },
    ]);
    expect(enrollmentOf(harness.repository, enrollment.orderId)?.state).toBe(
      "confirmed"
    );
  });

  test("reconciles only pending enrollments, the 8 oldest attempts, and rotates past them", async () => {
    const harness = makeHarness();
    seedEnrollment(harness.repository, {
      state: "failed",
      failureCode: "enrollment.abandoned",
      startedMinutesAgo: 25,
    });
    const pending = Array.from({ length: 10 }, (_, index) =>
      seedEnrollment(harness.repository, { startedMinutesAgo: 20 - index })
    );
    const orderIds = pending.map((row) => row.orderId);

    await harness.run((service) => service.listCards(accountId));
    const firstReads = [...harness.nexi.calls.getOrder];
    harness.nexi.calls.getOrder.length = 0;
    await harness.run((service) => service.listCards(accountId));
    const secondReads = [...harness.nexi.calls.getOrder];

    expect(firstReads.toSorted()).toEqual(orderIds.slice(0, 8).toSorted());
    expect(secondReads).toHaveLength(8);
    expect(secondReads.slice(0, 2).toSorted()).toEqual(
      orderIds.slice(8).toSorted()
    );
    expect(
      harness.repository.enrollments.filter((row) => row.state === "pending")
    ).toHaveLength(10);
  });

  test("reads the orders and the contract list concurrently", async () => {
    const harness = makeHarness();
    for (let index = 0; index < 3; index += 1) {
      seedEnrollment(harness.repository);
    }
    const allStarted = Deferred.makeUnsafe<void>();
    let started = 0;
    harness.nexi.beforeRead = Effect.suspend(() => {
      started += 1;
      return started === 4
        ? Deferred.succeed(allStarted, undefined)
        : Effect.void;
    }).pipe(
      Effect.andThen(Deferred.await(allStarted)),
      Effect.timeoutOrElse({
        duration: "1 second",
        orElse: () => Effect.die("Nexi reads ran one at a time"),
      })
    );

    expect(
      await harness.run((service) => service.listCards(accountId))
    ).toEqual([]);
    expect(started).toBe(4);
  });

  test("a failed read fails the listing after every attempted enrollment was touched", async () => {
    const harness = makeHarness();
    const failing = seedEnrollment(harness.repository, {
      startedMinutesAgo: 40,
    });
    const others = [6, 5].map((startedMinutesAgo) =>
      seedEnrollment(harness.repository, { startedMinutesAgo })
    );
    harness.nexi.orders.set(failing.orderId, nexiStatus(503));
    const stale = seedContract(
      harness.repository,
      contractIdOf("dhfailstale1")
    );

    const error = await harness.failure((service) =>
      service.listCards(accountId)
    );

    expect(error).toMatchObject({
      _tag: "SavedCardError",
      code: "unavailable",
    });
    expect(harness.nexi.calls.getOrder.toSorted()).toEqual(
      [failing, ...others].map((row) => row.orderId).toSorted()
    );
    expect(harness.repository.writes).toEqual([
      "touchEnrollment",
      "touchEnrollment",
      "touchEnrollment",
    ]);
    expect(harness.repository.enrollments.map((row) => row.state)).toEqual([
      "pending",
      "pending",
      "pending",
    ]);
    expect(
      contractOf(harness.repository, stale.providerContractId)?.state
    ).toBe("active");
    expect(harness.sections.held).toBe(0);
  });

  test.each([
    {
      name: "a failed contract listing",
      arrange: (harness: Harness) => {
        harness.nexi.listFailure = nexiStatus(500);
      },
    },
    {
      name: "a failed database read",
      arrange: (harness: Harness) => {
        harness.repository.failing.add("listActiveContracts");
      },
    },
  ])("$name never reads as an empty list", async ({ arrange }) => {
    const harness = makeHarness();
    seedContract(harness.repository, contractIdOf("dhoutage1"));
    harness.nexi.contracts = [cardContract(contractIdOf("dhoutage1"))];
    arrange(harness);

    const error = await harness.failure((service) =>
      service.listCards(accountId)
    );

    expect(error).toMatchObject({
      _tag: "SavedCardError",
      code: "unavailable",
    });
  });

  test("a Nexi customer listing 404 reads as no contracts", async () => {
    const harness = makeHarness();
    seedContract(harness.repository, contractIdOf("dhgone1"));
    harness.nexi.listFailure = nexiStatus(404);

    expect(
      await harness.run((service) => service.listCards(accountId))
    ).toEqual([]);
    expect(contractOf(harness.repository, contractIdOf("dhgone1"))?.state).toBe(
      "removed"
    );
  });
});

// --- Provider deadline -------------------------------------------------------

describe("SavedCardService provider deadline", () => {
  const productionEnv = { WORKSPACE_DEPLOYMENT_STAGE: "production" };

  /** Makes every Nexi read hang, and resolves once the first one started. */
  const hangReads = (nexi: NexiState) => {
    const started = Deferred.makeUnsafe<void>();
    nexi.beforeRead = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Effect.never)
    );
    return Deferred.await(started);
  };

  test("a hung Nexi call fails the listing unavailable at the deadline and releases the section", async () => {
    const harness = makeHarness(productionEnv);
    seedContract(harness.repository, contractIdOf("dhhung1"));
    const readStarted = hangReads(harness.nexi);

    const { error, runningBeforeDeadline } = await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* SavedCardService;
        const fiber = yield* Effect.forkChild(
          Effect.flip(service.listCards(accountId))
        );
        yield* readStarted;
        yield* TestClock.adjust("9 seconds");
        const runningBeforeDeadline = fiber.pollUnsafe() === undefined;
        yield* TestClock.adjust("1 second");
        return { error: yield* Fiber.join(fiber), runningBeforeDeadline };
      }).pipe(harness.provide, Effect.provide(TestClock.layer()))
    );

    expect(runningBeforeDeadline).toBe(true);
    expect(error).toMatchObject({
      _tag: "SavedCardError",
      code: "unavailable",
      cause: "provider_deadline",
    });
    expect(harness.sections.entries).toHaveLength(1);
    expect(harness.sections.held).toBe(0);
  });

  test("deletion's provider work has no deadline", async () => {
    const harness = makeHarness(productionEnv);
    seedContract(harness.repository, contractIdOf("dhhung2"));
    const readStarted = hangReads(harness.nexi);

    const stillRunning = await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* SavedCardService;
        const fiber = yield* Effect.forkChild(service.prepareDeletion);
        yield* readStarted;
        yield* TestClock.adjust("10 minutes");
        const running = fiber.pollUnsafe() === undefined;
        yield* Fiber.interrupt(fiber);
        return running;
      }).pipe(harness.provide, Effect.provide(TestClock.layer()))
    );

    expect(stillRunning).toBe(true);
  });
});

// --- removeCard ----------------------------------------------------------------

describe("SavedCardService.removeCard", () => {
  const contractId = contractIdOf("dhremove1");

  test.each([
    { name: "an unknown card", arrange: () => {}, states: [] },
    {
      name: "a removed card",
      arrange: (repository: RepositoryState) => {
        seedContract(repository, contractId, { state: "removed" });
      },
      states: ["removed"],
    },
    {
      name: "another account's card",
      arrange: (repository: RepositoryState) => {
        seedContract(repository, contractId, {
          customerAccountId: otherAccountId,
          providerCustomerId: getSavedCardCustomerReference(otherAccountId),
        });
      },
      states: ["active"],
    },
  ])(
    "$name is left alone without reaching Nexi",
    async ({ arrange, states }) => {
      const harness = makeHarness();
      arrange(harness.repository);
      harness.nexi.contracts = [cardContract(contractId)];

      await harness.run((service) => service.removeCard(accountId, contractId));

      expectNoSideEffects(harness);
      expect(harness.repository.contracts.map((row) => row.state)).toEqual([
        ...states,
      ]);
    }
  );

  test("deactivates the card, confirms it left the list, then removes it", async () => {
    const harness = makeHarness();
    seedContract(harness.repository, contractId);
    harness.nexi.contracts = [cardContract(contractId)];

    await harness.run((service) => service.removeCard(accountId, contractId));

    expect(harness.nexi.calls.sequence).toEqual([
      `deactivateContract:${contractId}`,
      "listCustomerContracts",
    ]);
    expect(harness.nexi.calls.listCustomerContracts).toEqual([
      customerReference,
    ]);
    expect(contractOf(harness.repository, contractId)?.state).toBe("removed");
  });

  test("a card Nexi still lists stays active and fails unavailable", async () => {
    const harness = makeHarness();
    seedContract(harness.repository, contractId);
    harness.nexi.contracts = [cardContract(contractId)];
    harness.nexi.deactivation.set(contractId, { staysListed: true });

    const error = await harness.failure((service) =>
      service.removeCard(accountId, contractId)
    );

    expect(error).toMatchObject({
      _tag: "SavedCardError",
      code: "unavailable",
      cause: "contract_deactivation_unconfirmed",
    });
    expect(contractOf(harness.repository, contractId)?.state).toBe("active");
  });

  test.each([
    { name: "a deactivation 404", failure: () => nexiStatus(404) },
    { name: "a deactivation 503", failure: () => nexiStatus(503) },
    { name: "a deactivation network failure", failure: nexiNetworkFailure },
  ])(
    "$name is settled by the list: a card gone from it is removed",
    async ({ failure }) => {
      const harness = makeHarness();
      seedContract(harness.repository, contractId);
      harness.nexi.contracts = [cardContract(contractId)];
      harness.nexi.deactivation.set(contractId, { failure: failure() });

      await harness.run((service) => service.removeCard(accountId, contractId));

      expect(contractOf(harness.repository, contractId)?.state).toBe("removed");
    }
  );

  test("a failed re-list keeps the card active", async () => {
    const harness = makeHarness();
    seedContract(harness.repository, contractId);
    harness.nexi.listFailure = nexiStatus(502);

    const error = await harness.failure((service) =>
      service.removeCard(accountId, contractId)
    );

    expect(error).toMatchObject({
      _tag: "SavedCardError",
      code: "unavailable",
    });
    expect(contractOf(harness.repository, contractId)?.state).toBe("active");
  });
});

// --- Account deletion ------------------------------------------------------------

describe("SavedCardService.prepareDeletion", () => {
  test("an account without pending enrollments or cards reaches no provider", async () => {
    const harness = makeHarness();
    seedEnrollment(harness.repository, {
      state: "failed",
      failureCode: "enrollment.abandoned",
    });
    seedEnrollment(harness.repository, { state: "confirmed" });

    await harness.run((service) => service.prepareDeletion);

    expectNoSideEffects(harness);
    expect(harness.sections.entries).toEqual([]);
  });

  test.each([
    {
      name: "a young enrollment without activity",
      arrange: () => {},
    },
    {
      name: "an authorized enrollment whose contract isn't listed yet",
      arrange: (nexi: NexiState, orderId: NexiOrderId) => {
        nexi.orders.set(orderId, verificationOrder(orderId, "AUTHORIZED"));
      },
    },
  ])("$name fails enrollment_unresolved", async ({ arrange }) => {
    const harness = makeHarness();
    const enrollment = seedEnrollment(harness.repository);
    arrange(harness.nexi, enrollment.orderId);

    const error = await harness.failure((service) => service.prepareDeletion);

    expect(error).toMatchObject({
      _tag: "SavedCardError",
      code: "enrollment_unresolved",
    });
    expect(enrollmentOf(harness.repository, enrollment.orderId)?.state).toBe(
      "pending"
    );
  });

  test("settles every pending enrollment, past the listing's bound", async () => {
    const harness = makeHarness();
    const abandoned = Array.from({ length: 9 }, () =>
      seedEnrollment(harness.repository, { startedMinutesAgo: 40 })
    );
    const declined = seedEnrollment(harness.repository);
    harness.nexi.orders.set(
      declined.orderId,
      verificationOrder(declined.orderId, "DECLINED")
    );
    const authorized = seedEnrollment(harness.repository);
    harness.nexi.orders.set(
      authorized.orderId,
      verificationOrder(authorized.orderId, "AUTHORIZED")
    );
    harness.nexi.contracts = [cardContract(authorized.providerContractId)];

    await harness.run((service) => service.prepareDeletion);

    expect(harness.nexi.calls.getOrder).toHaveLength(11);
    expect(harness.nexi.calls.listCustomerContracts).toEqual([
      customerReference,
    ]);
    for (const row of abandoned) {
      expect(enrollmentOf(harness.repository, row.orderId)).toMatchObject({
        state: "failed",
        failureCode: "enrollment.abandoned",
      });
    }
    expect(enrollmentOf(harness.repository, declined.orderId)?.state).toBe(
      "failed"
    );
    expect(enrollmentOf(harness.repository, authorized.orderId)?.state).toBe(
      "confirmed"
    );
    expect(
      contractOf(harness.repository, authorized.providerContractId)?.state
    ).toBe("active");
    expect(harness.sections.entries).toEqual([]);
  });

  test("a failed Nexi read fails unavailable", async () => {
    const harness = makeHarness();
    const enrollment = seedEnrollment(harness.repository, {
      startedMinutesAgo: 40,
    });
    harness.nexi.orders.set(enrollment.orderId, nexiNetworkFailure());

    const error = await harness.failure((service) => service.prepareDeletion);

    expect(error).toMatchObject({
      _tag: "SavedCardError",
      code: "unavailable",
    });
  });
});

describe("SavedCardService.deactivateAllForDeletion", () => {
  const storedCard = contractIdOf("dhstored1");
  const listedCard = contractIdOf("dhlisted1");
  const merchantCard = contractIdOf("dhmerchant1");

  test("an account that never enrolled reaches no provider", async () => {
    const harness = makeHarness();

    await harness.run((service) => service.deactivateAllForDeletion);

    expectNoSideEffects(harness);
    expect(harness.sections.entries).toEqual([]);
  });

  test("deactivates listed, stored, and confirmed contracts, then confirms the list is empty", async () => {
    const harness = makeHarness();
    seedContract(harness.repository, storedCard);
    const confirmed = seedEnrollment(harness.repository, {
      state: "confirmed",
    });
    const failed = seedEnrollment(harness.repository, {
      state: "failed",
      failureCode: "enrollment.abandoned",
    });
    harness.nexi.contracts = [
      cardContract(listedCard),
      cardContract(merchantCard, { contractType: "MIT_UNSCHEDULED" }),
    ];

    await harness.run((service) => service.deactivateAllForDeletion);

    expect(harness.nexi.calls.deactivateContract.toSorted()).toEqual(
      [
        storedCard,
        listedCard,
        merchantCard,
        confirmed.providerContractId,
      ].toSorted()
    );
    expect(harness.nexi.calls.deactivateContract).not.toContain(
      failed.providerContractId
    );
    expect(harness.nexi.calls.listCustomerContracts).toEqual([
      customerReference,
      customerReference,
    ]);
    expect(harness.repository.writes).toEqual([]);
    expect(harness.sections.entries).toEqual([]);
  });

  test("a contract Nexi still lists afterwards fails unavailable", async () => {
    const harness = makeHarness();
    seedEnrollment(harness.repository, { state: "confirmed" });
    harness.nexi.contracts = [cardContract(listedCard)];
    harness.nexi.deactivation.set(listedCard, { staysListed: true });

    const error = await harness.failure(
      (service) => service.deactivateAllForDeletion
    );

    expect(error).toMatchObject({
      _tag: "SavedCardError",
      code: "unavailable",
      cause: "contract_deactivation_unconfirmed",
    });
  });

  test("deactivation failures are ignored when the list comes back empty", async () => {
    const harness = makeHarness();
    seedContract(harness.repository, storedCard);
    harness.nexi.contracts = [cardContract(listedCard)];
    harness.nexi.deactivation.set(storedCard, { failure: nexiStatus(404) });
    harness.nexi.deactivation.set(listedCard, { failure: nexiStatus(503) });

    await harness.run((service) => service.deactivateAllForDeletion);

    expect(harness.nexi.calls.deactivateContract.toSorted()).toEqual(
      [storedCard, listedCard].toSorted()
    );
  });

  test("enrollments without any contract need only the list", async () => {
    const harness = makeHarness();
    seedEnrollment(harness.repository, {
      state: "failed",
      failureCode: "enrollment.abandoned",
    });

    await harness.run((service) => service.deactivateAllForDeletion);

    expect(harness.nexi.calls.sequence).toEqual(["listCustomerContracts"]);
  });

  test("a failed first listing fails unavailable before any deactivation", async () => {
    const harness = makeHarness();
    seedContract(harness.repository, storedCard);
    harness.nexi.listFailure = nexiStatus(500);

    const error = await harness.failure(
      (service) => service.deactivateAllForDeletion
    );

    expect(error).toMatchObject({
      _tag: "SavedCardError",
      code: "unavailable",
    });
    expect(harness.nexi.calls.deactivateContract).toEqual([]);
  });
});
