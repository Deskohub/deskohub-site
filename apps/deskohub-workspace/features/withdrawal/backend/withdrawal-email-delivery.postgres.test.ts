import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import {
  type EmailProvider,
  EmailProviders,
  NetworkError,
} from "@deskohub/email";
import {
  EmailConfigTag,
  EmailServiceTag,
} from "@deskohub/email/backend/service";
import { makeEmailProviderFake } from "@deskohub/email/testing";
import { testEmailAddress } from "@deskohub/test-email";
import { AdministrationWorkspaceReservationId } from "@deskohub/workspace-admin-api";
import { retryReservationWithdrawal } from "@deskohub/workspace-backend/features/administration/reservation-withdrawal-settlement";
import { prepareReservationWithdrawal } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawal-contracts";
import { WithdrawableContractFamilies } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawable-contract-families";
import { WithdrawalEmails } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal-emails.service";
import { storedActionOf } from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import { Deferred, Effect, Fiber, Layer, ManagedRuntime, Option } from "effect";
import {
  CustomerAccountSections,
  HeldCustomerAccount,
} from "@/features/account";
import { currencyCZK } from "@/shared/money/currencies";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { ContractCancellationError } from "../withdrawable-contract";
import { WithdrawalRepository } from "./withdrawal.repository";
import { WithdrawalService } from "./withdrawal.service";
import { WithdrawalRecording } from "./withdrawal-recording";

const database =
  await createWorkspacePostgresSuiteDatabase("withdrawal_emails");
afterAll(() => database?.close());

const receipt = "workspace-withdrawal-receipt";
const notice = "workspace-withdrawal-notice";
const emails = [receipt, notice] as const;
const customerEmail = testEmailAddress("withdrawal-customer");

/**
 * What happens to a send: the provider `answers` it, refuses it, or accepts
 * it and the answer is `lost`; the worker stops before or after acceptance;
 * or the answer comes only once `answerSlow` runs.
 */
type SendOutcome =
  | "answers"
  | "refuses"
  | "lost"
  | "stops before"
  | "stops after"
  | "slow";

const onRepository = <A, E>(
  operation: (
    repository: typeof WithdrawalRepository.Service
  ) => Effect.Effect<A, E>
) =>
  Effect.gen(function* () {
    return yield* operation(yield* WithdrawalRepository);
  });

const onService = <A, E>(
  operation: (service: typeof WithdrawalService.Service) => Effect.Effect<A, E>
) =>
  Effect.gen(function* () {
    return yield* operation(yield* WithdrawalService);
  });

/** Settles one recorded withdrawal over the real ledger, service and emails. */
const setUp = async () => {
  const { layer, db, pool } = requireTestDatabase(database);
  const fake = makeEmailProviderFake();
  /** The category of each distinct email the provider delivered, by its id. */
  const delivered = new Map<string, string | undefined>();
  let outcomeOf: (category: string | undefined) => SendOutcome = () =>
    "answers";
  let contractCancels = true;
  let cancellations = 0;
  let suspended = Deferred.makeUnsafe<void>();
  const slowAnswer = Deferred.makeUnsafe<void>();

  const provider: EmailProvider = {
    ...fake.provider,
    send: Effect.fnUntraced(function* (message) {
      const category = message.tags?.[0];
      const outcome = outcomeOf(category);
      const suspend = Effect.andThen(
        Deferred.succeed(suspended, undefined),
        Effect.never
      );
      if (outcome === "stops before") return yield* suspend;
      if (outcome === "refuses") {
        return yield* new NetworkError({ message: "provider unavailable" });
      }
      const result = yield* fake.provider.send(message);
      delivered.set(result.id, category);
      if (outcome === "stops after") return yield* suspend;
      if (outcome === "slow") {
        yield* Deferred.succeed(suspended, undefined);
        yield* Deferred.await(slowAnswer);
      }
      if (outcome === "lost") {
        return yield* new NetworkError({ message: "answer lost" });
      }
      return result;
    }),
  };

  const emailConfig = Layer.succeed(EmailConfigTag, {
    defaultFrom: { email: testEmailAddress("workspace") },
  });
  const sender = EmailServiceTag.Default.pipe(
    Layer.provide(
      Layer.succeed(EmailProviders, {
        transactional: [provider],
        marketing: [],
        marketingCategories: new Set<string>(),
      })
    ),
    Layer.provideMerge(emailConfig)
  );
  const runtime = ManagedRuntime.make(
    WithdrawalService.Default.pipe(
      Layer.provide(WithdrawalEmails.Default),
      Layer.provide(sender),
      Layer.provide(Layer.mock(WithdrawalRecording, {})),
      Layer.provide(
        Layer.succeed(WithdrawableContractFamilies, {
          get: () => ({
            kind: "reservation",
            cancel: () =>
              Effect.suspend(() => {
                cancellations++;
                return contractCancels
                  ? Effect.void
                  : Effect.fail(
                      new ContractCancellationError({
                        kind: "reservation",
                        code: "synthetic_refusal",
                        transient: false,
                        message: "Synthetic cancellation refusal.",
                      })
                    );
              }),
          }),
        })
      ),
      Layer.provide(
        Layer.mock(CustomerAccountSections, {
          withActiveAccount: (accountId, section) =>
            section.pipe(
              Effect.provideService(HeldCustomerAccount, {
                accountId,
                email: customerEmail,
              })
            ),
        })
      ),
      Layer.provideMerge(WithdrawalRepository.Default),
      Layer.provideMerge(layer)
    )
  );

  const fixtures = workspaceFixtures(db);
  const accountId = await Effect.runPromise(fixtures.customerAccount());
  const administrator = await Effect.runPromise(
    fixtures.account("withdrawal-administrator")
  );
  const { id } = await Effect.runPromise(
    fixtures.reservation({
      author: accountId,
      stage: {
        reservation: "confirmed",
        payment: "paid",
        fulfillment: "fulfilled",
      },
    })
  );
  const contract = { kind: "reservation", id } as const;
  const submittedAt = Temporal.Now.instant().round("millisecond");
  await runtime.runPromise(
    onRepository((repository) =>
      repository.record({
        contract,
        accountId,
        locale: "cs-CZ",
        contractLabel: "Office · 10.–12. 1. 2027",
        statementName: "Synthetic Customer",
        submittedAt,
        periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
        paidAmount: currencyCZK(300_000),
        refundAmount: currencyCZK(300_000),
        refundBasis: { kind: "full" },
        prepareContract: prepareReservationWithdrawal(id),
      })
    )
  );

  return {
    /** The run the customer's request starts, on the backend or the website. */
    firstRun: onService((service) =>
      service.settleRecorded({
        contract,
        receiptEmail: customerEmail,
        submittedAt,
      })
    ),
    /** A scheduled retry, by whichever worker claims the withdrawal. */
    retry: onService((service) => service.settleDue({ limit: 5 })),
    /** An administrator's retry, and what its record says. */
    recordRetry: async () =>
      (
        await runtime.runPromise(
          storedActionOf(
            "administration.retryReservationWithdrawal",
            administrator,
            retryReservationWithdrawal(
              AdministrationWorkspaceReservationId.make(id)
            )
          )
        )
      ).record,
    contractCancels: (next: boolean) => {
      contractCancels = next;
    },
    run: runtime.runPromise,
    fork: runtime.runFork,
    onSend: (next: typeof outcomeOf) => {
      outcomeOf = next;
    },
    /** Waits until a run is stopped or waiting inside a send. */
    untilSuspended: async () => {
      await Effect.runPromise(Deferred.await(suspended));
      suspended = Deferred.makeUnsafe<void>();
    },
    answerSlow: () =>
      Effect.runPromise(Deferred.succeed(slowAnswer, undefined)),
    /** Lets a left claim expire and every scheduled retry come due. */
    passRetryDelay: () =>
      pool.query(
        `update contract_withdrawals set
           settlement_claimed_at = settlement_claimed_at - interval '11 minutes',
           next_settlement_at = now() - interval '1 minute',
           receipt_retry_at = null,
           operator_notice_retry_at = null
         where contract_id = $1`,
        [id]
      ),
    /** The provider remembers a key for 24 hours. */
    passReplayWindow: fake.expireKeys,
    /** Renders later emails differently, as a release with new wording would. */
    changeEmailContent: () =>
      pool.query(
        "update contract_withdrawals set contract_label = 'Office, reworded' where contract_id = $1",
        [id]
      ),
    cancellations: () => cancellations,
    delivered: () => ({
      receipts: [...delivered.values()].filter((sent) => sent === receipt)
        .length,
      notices: [...delivered.values()].filter((sent) => sent === notice).length,
    }),
    progress: async () => {
      const withdrawal = Option.getOrThrow(
        await runtime.runPromise(
          onRepository((repository) => repository.findByContract(contract))
        )
      );
      return {
        receiptSent: withdrawal.receiptSentAt !== null,
        settled: withdrawal.settledAt !== null,
      };
    },
    /**
     * Whether a website release from before `takeRecordingClaim` would settle
     * now. Once the backend answered, it read the withdrawal and settled only
     * if the claim was still the one the recording took.
     */
    olderWebsiteSettles: async () => {
      const { settlementClaimedAt } = Option.getOrThrow(
        await runtime.runPromise(
          onRepository((repository) => repository.findByContract(contract))
        )
      );
      return settlementClaimedAt?.equals(submittedAt) ?? false;
    },
  };
};

const once = { receipts: 1, notices: 1 };

describe.skipIf(!database)("Withdrawal email delivery on Postgres", () => {
  test("a retry after the provider's answers were lost sends nothing twice", async () => {
    const withdrawal = await setUp();
    withdrawal.onSend(() => "lost");
    await withdrawal.run(withdrawal.firstRun);
    expect(await withdrawal.progress()).toMatchObject({ receiptSent: false });

    withdrawal.onSend(() => "answers");
    await withdrawal.passRetryDelay();
    await withdrawal.run(withdrawal.retry);

    expect(withdrawal.delivered()).toEqual(once);
    expect(await withdrawal.progress()).toEqual({
      receiptSent: true,
      settled: true,
    });
  });

  test.each(
    emails.flatMap((email) =>
      (["stops before", "stops after"] as const).map(
        (outcome) => [outcome, email] as const
      )
    )
  )(
    "a worker that %s the provider accepts the %s leaves one of each email",
    async (outcome, email) => {
      const withdrawal = await setUp();
      withdrawal.onSend((category) =>
        category === email ? outcome : "answers"
      );
      const stopped = withdrawal.fork(withdrawal.firstRun);
      await withdrawal.untilSuspended();
      await withdrawal.run(Fiber.interrupt(stopped));

      withdrawal.onSend(() => "answers");
      await withdrawal.passRetryDelay();
      await withdrawal.run(withdrawal.retry);

      expect(withdrawal.delivered()).toEqual(once);
      expect(await withdrawal.progress()).toMatchObject({ settled: true });
    }
  );

  test("the backend and the website settling at once send one of each email and cancel once", async () => {
    const withdrawal = await setUp();
    await Promise.all([
      withdrawal.run(withdrawal.firstRun),
      withdrawal.run(withdrawal.firstRun),
    ]);

    expect(withdrawal.delivered()).toEqual(once);
    expect(withdrawal.cancellations()).toBe(1);
    expect(await withdrawal.progress()).toMatchObject({ settled: true });
  });

  test.each(emails)(
    "the website leaves a run that stopped after the %s to the scheduled retry",
    async (email) => {
      const withdrawal = await setUp();
      withdrawal.onSend((category) =>
        category === email ? "stops after" : "answers"
      );
      const backend = withdrawal.fork(withdrawal.firstRun);
      await withdrawal.untilSuspended();
      withdrawal.onSend(() => "answers");
      await withdrawal.run(withdrawal.firstRun);
      await withdrawal.run(Fiber.interrupt(backend));
      await withdrawal.run(withdrawal.firstRun);
      expect(withdrawal.cancellations()).toBe(0);
      expect(await withdrawal.progress()).toMatchObject({ settled: false });

      await withdrawal.passRetryDelay();
      await withdrawal.run(withdrawal.retry);
      expect(withdrawal.delivered()).toEqual(once);
      expect(withdrawal.cancellations()).toBe(1);
      expect(await withdrawal.progress()).toMatchObject({ settled: true });
    }
  );

  test.each([
    ["finished", () => "answers"],
    ["failed a step", () => "refuses"],
  ] as const)(
    "an older website release leaves a backend run that %s alone",
    async (_how, outcome) => {
      const withdrawal = await setUp();
      // Only a backend that never started leaves the withdrawal to it.
      expect(await withdrawal.olderWebsiteSettles()).toBe(true);
      withdrawal.onSend(outcome);
      await withdrawal.run(withdrawal.firstRun);
      expect(await withdrawal.olderWebsiteSettles()).toBe(false);
    }
  );

  test.each(
    emails.flatMap((email) =>
      (["stops before", "stops after"] as const).map(
        (outcome) => [outcome, email] as const
      )
    )
  )(
    "an older website release leaves a backend run that %s the %s alone",
    async (outcome, email) => {
      const withdrawal = await setUp();
      withdrawal.onSend((category) =>
        category === email ? outcome : "answers"
      );
      const backend = withdrawal.fork(withdrawal.firstRun);
      await withdrawal.untilSuspended();
      expect(await withdrawal.olderWebsiteSettles()).toBe(false);
      await withdrawal.run(Fiber.interrupt(backend));
      expect(await withdrawal.olderWebsiteSettles()).toBe(false);
    }
  );

  test("a slow worker and the one that takes over send one of each email", async () => {
    const withdrawal = await setUp();
    withdrawal.onSend(() => "slow");
    const slow = withdrawal.fork(withdrawal.firstRun);
    await withdrawal.untilSuspended();

    withdrawal.onSend(() => "answers");
    await withdrawal.passRetryDelay();
    await withdrawal.run(withdrawal.retry);
    await withdrawal.answerSlow();
    await withdrawal.run(Fiber.join(slow));

    expect(withdrawal.delivered()).toEqual(once);
    expect(await withdrawal.progress()).toMatchObject({ settled: true });
  });

  test("two workers retrying at once send one of each email", async () => {
    const withdrawal = await setUp();
    withdrawal.onSend(() => "refuses");
    await withdrawal.run(withdrawal.firstRun);
    expect(withdrawal.delivered()).toEqual({ receipts: 0, notices: 0 });

    withdrawal.onSend(() => "answers");
    await withdrawal.passRetryDelay();
    const runs = await Promise.all([
      withdrawal.run(withdrawal.retry),
      withdrawal.run(withdrawal.retry),
    ]);

    expect(runs.map(({ claimed }) => claimed).sort()).toEqual([0, 1]);
    expect(withdrawal.delivered()).toEqual(once);
  });

  test("a receipt still unconfirmed after the replay window is sent, not assumed", async () => {
    const withdrawal = await setUp();
    withdrawal.onSend((category) =>
      category === receipt ? "refuses" : "answers"
    );
    await withdrawal.run(withdrawal.firstRun);

    withdrawal.passReplayWindow();
    await withdrawal.passRetryDelay();
    withdrawal.onSend(() => "lost");
    await withdrawal.run(withdrawal.retry);
    expect(await withdrawal.progress()).toMatchObject({ receiptSent: false });

    withdrawal.passReplayWindow();
    await withdrawal.passRetryDelay();
    withdrawal.onSend(() => "answers");
    await withdrawal.run(withdrawal.retry);

    // Nobody can tell by now that the lost answer was an acceptance.
    expect(withdrawal.delivered()).toEqual({ receipts: 2, notices: 1 });
    expect(await withdrawal.progress()).toMatchObject({ receiptSent: true });
  });

  test("a receipt the provider refuses for changed content stays owed until it is sent", async () => {
    const withdrawal = await setUp();
    withdrawal.onSend((category) =>
      category === receipt ? "lost" : "answers"
    );
    await withdrawal.run(withdrawal.firstRun);

    withdrawal.onSend(() => "answers");
    await withdrawal.changeEmailContent();
    await withdrawal.passRetryDelay();
    await withdrawal.run(withdrawal.retry);
    expect(await withdrawal.progress()).toEqual({
      receiptSent: false,
      settled: false,
    });

    withdrawal.passReplayWindow();
    await withdrawal.passRetryDelay();
    await withdrawal.run(withdrawal.retry);
    expect(await withdrawal.progress()).toEqual({
      receiptSent: true,
      settled: true,
    });
  });

  test("an administrator's retry is recorded as pending until every step is done", async () => {
    const withdrawal = await setUp();
    withdrawal.onSend(() => "refuses");
    withdrawal.contractCancels(false);
    await withdrawal.run(withdrawal.firstRun);

    // Each step that fails is tried again on a schedule.
    expect(await withdrawal.recordRetry()).toBe("pending");
    // The receipt goes out, and the steps after it fail.
    withdrawal.onSend((category) =>
      category === receipt ? "answers" : "refuses"
    );
    expect(await withdrawal.recordRetry()).toBe("pending");
    expect(withdrawal.delivered()).toEqual({ receipts: 1, notices: 0 });
    withdrawal.onSend(() => "answers");
    expect(await withdrawal.recordRetry()).toBe("pending");
    withdrawal.contractCancels(true);
    expect(await withdrawal.recordRetry()).toBe("succeeded");
    expect(await withdrawal.recordRetry()).toBe("replayed");
    expect(withdrawal.delivered()).toEqual(once);
  });

  test("a retry while another run holds the withdrawal is recorded as pending", async () => {
    const withdrawal = await setUp();
    withdrawal.onSend(() => "slow");
    const running = withdrawal.fork(withdrawal.firstRun);
    await withdrawal.untilSuspended();

    expect(await withdrawal.recordRetry()).toBe("pending");

    withdrawal.answerSlow();
    await Effect.runPromise(Fiber.join(running));
    expect(await withdrawal.recordRetry()).toBe("replayed");
  });
});
