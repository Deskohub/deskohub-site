import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { CurrentCustomerSession } from "@deskohub/workspace-customer-api";
import {
  CustomerAccountAccessError,
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  layerCallerContextClient,
  PassesCheckoutRpcs,
  RequireCustomer,
} from "@deskohub/workspace-rpc";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Data, Effect, Exit, Layer, Option } from "effect";
import { RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { collectQueuePublications } from "../../shared/backend/queue/collected-queue-publisher";
import { workspaceHost } from "../../shared/workspace-host";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import type { CustomerAccountSession } from "../account/auth/customer-account-session";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CheckoutAnalytics } from "../checkout/backend/analytics/checkout-analytics.service";
import type { PaymentChannel } from "../checkout/checkout-payment-runtime";
import { recordSentPaymentAnalytics } from "../checkout/sent-payment-analytics.test-utils";
import { onlyReleased } from "../feature-flags/backend/fixed-release-switches.test-utils";
import { contractWithdrawalFixture } from "../withdrawal/backend/contract-withdrawal.test-utils";
import {
  type ContractWithdrawal,
  WithdrawalRepository,
} from "../withdrawal/backend/withdrawal.repository";
import type { WithdrawableContractRef } from "../withdrawal/withdrawable-contract";
import type { EntryPackStatus } from "./backend/entry-pack-status";

const accountId = customerAccountIdSchema.make("synthetic-pass-buyer");
const otherAccountId = customerAccountIdSchema.make("synthetic-pass-holder");
const email = testEmailAddress("passes-checkout-rpc");
const orderId = orderIdSchema.make("72823c14-d2de-4a19-94ec-8b70ad590242");
const attempt = {
  id: paymentAttemptIdSchema.make("0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11"),
  workspaceReservationId: null,
  provider: "nexi" as const,
  amount: { value: 115_000, exponent: 2, currency: "CZK" },
};
const timestamp = Temporal.Instant.from("2099-07-01T09:30:00Z");
const validFrom = plainDateStringSchema.make("2026-06-10");
const validUntil = plainDateStringSchema.make("2026-07-10");
const recordedRefundAmount: Money = {
  value: 115_000,
  exponent: 2,
  currency: "CZK",
};

const makeSession = (
  id: CustomerAccountId = accountId
): CustomerAccountSession => ({
  accountId: id,
  email,
  deletionRequested: false,
  displayName: "Synthetic Buyer",
  accountCreatedAt: Temporal.Instant.from("2026-01-01T00:00:00Z"),
  accountUpdatedAt: Temporal.Instant.from("2026-01-01T00:00:00Z"),
});

class SyntheticFailure extends Data.TaggedError("SyntheticFailure")<{
  readonly message: string;
}> {}

let refuses = false;
let nextStatus: EntryPackStatus = { status: "not_found" };
let activeSession: Effect.Effect<
  CustomerAccountSession,
  CustomerAccountAccessError
> = Effect.succeed(makeSession(accountId));
let nextWithdrawal: Effect.Effect<
  Option.Option<ContractWithdrawal>,
  EffectDrizzleQueryError
> = Effect.succeed(Option.none());
const withdrawalLookups: WithdrawableContractRef[] = [];

const sent = await recordSentPaymentAnalytics();

const originalWithdrawals = WithdrawalRepository.Default;
afterAll(() => {
  WithdrawalRepository.Default = originalWithdrawals;
});
WithdrawalRepository.Default = Layer.mock(WithdrawalRepository, {
  findByContract: (contract) =>
    Effect.suspend(() => {
      withdrawalLookups.push(contract);
      return nextWithdrawal;
    }),
});

const passServices = await import("./pass-checkout-services");
mock.module("./pass-checkout-services", () => ({
  ...passServices,
  passCheckoutServices: ({
    channel,
  }: {
    readonly channel: PaymentChannel<never, never>;
  }) =>
    Layer.merge(
      channel.analytics,
      Layer.mock(CurrentCustomerAccount, {
        requireActive: Effect.suspend(() => activeSession),
      })
    ),
}));

const passCheckout = await import("./backend/pass-checkout");
mock.module("./backend/pass-checkout", () => ({
  ...passCheckout,
  payPassCheckout: () =>
    Effect.gen(function* () {
      const analytics = yield* CheckoutAnalytics;
      yield* analytics.paymentStarted({ attempt, timestamp });
      yield* analytics.paymentFailed({
        attempt,
        timestamp,
        failureReason: "nexi_hpp_create_failed",
      });
      if (refuses)
        return yield* new SyntheticFailure({ message: "Synthetic refusal." });
      return {
        status: "hosted" as const,
        statusUrl: `/cs-CZ/passes/status/${orderId}`,
        redirectUrl: "https://payments.example.test/hosted",
      };
    }),
}));

const passStatus = await import("./backend/entry-pack-status");
mock.module("./backend/entry-pack-status", () => ({
  ...passStatus,
  loadEntryPackStatus: () =>
    Effect.gen(function* () {
      const analytics = yield* CheckoutAnalytics;
      yield* analytics.paymentCompleted({ attempt, timestamp });
      yield* analytics.paymentAbandoned({ attempt, timestamp });
      if (refuses)
        return yield* new SyntheticFailure({ message: "Synthetic refusal." });
      return nextStatus;
    }),
}));

const { PassesCheckoutRpcHandlers } = await import(
  "./passes-checkout-rpc-handlers"
);

// The mocked checkout steps never query it; nothing listens on port 1.
const untouchedDatabase = Layer.merge(
  Layer.effect(
    WorkspaceDatabase,
    Effect.map(databaseClient, WorkspaceDatabase.make)
  ),
  Layer.effect(
    WorkspaceDatabaseAdvisoryLock,
    Effect.map(SqlClient.SqlClient, (client) =>
      WorkspaceDatabaseAdvisoryLock.make({ client, maxConnections: 1 })
    )
  )
).pipe(
  Layer.provide(
    databasePostgresLayer({
      connectionString: "postgres://127.0.0.1:1/synthetic",
      maxConnections: 1,
      applicationName: "passes-checkout-rpc-handlers-test",
    })
  )
);

const client = RpcTest.makeClient(PassesCheckoutRpcs, { flatten: true });

const call = <A, E>(
  run: (rpc: Effect.Success<typeof client>) => Effect.Effect<A, E>
) =>
  Effect.runPromiseExit(
    client.pipe(
      Effect.flatMap(run),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          PassesCheckoutRpcHandlers,
          CallerContextLive,
          Layer.succeed(RequireCustomer, (effect) =>
            Effect.provideService(effect, CurrentCustomerSession, {
              accountId,
              email,
              locale: null,
            })
          ),
          onlyReleased(),
          collectQueuePublications([]),
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          })
        ).pipe(
          Layer.provide(
            Layer.merge(untouchedDatabase, workspaceHost("ordinary"))
          )
        )
      )
    )
  );

beforeEach(() => {
  sent.length = 0;
  refuses = false;
  nextStatus = { status: "not_found" };
  activeSession = Effect.succeed(makeSession(accountId));
  nextWithdrawal = Effect.succeed(Option.none());
  withdrawalLookups.length = 0;
});

test("PassesCheckout.pay sends its pass payment analytics and lists none in its answer", async () => {
  const expected = (["started", "failed"] as const).map((kind) => ({
    kind,
    paymentAttemptId: attempt.id,
    timestamp: timestamp.toString(),
  }));

  const settled = await call((rpc) =>
    rpc("PassesCheckout.pay", {
      orderId,
      productKind: "entry-pack",
      provider: "nexi",
      terms: [],
      accepted: true,
      acceptedDocuments: [],
    })
  );
  expect(Exit.isSuccess(settled) && settled.value.result.analytics).toEqual([]);
  expect(sent).toEqual(expected);

  sent.length = 0;
  refuses = true;
  const refused = await call((rpc) =>
    rpc("PassesCheckout.pay", {
      orderId,
      productKind: "entry-pack",
      provider: "nexi",
      terms: [],
      accepted: true,
      acceptedDocuments: [],
    })
  );
  expect(Exit.isFailure(refused)).toBe(true);
  expect(sent).toEqual(expected);
});

test("PassesCheckout.refreshPurchaseStatus sends completed and abandoned pass analytics and lists none in its answer", async () => {
  const expected = (["completed", "abandoned"] as const).map((kind) => ({
    kind,
    paymentAttemptId: attempt.id,
    timestamp: timestamp.toString(),
  }));

  const settled = await call((rpc) =>
    rpc("PassesCheckout.refreshPurchaseStatus", {
      orderId,
      viewer: "site",
      provider: "nexi",
    })
  );
  expect(Exit.isSuccess(settled) && settled.value.result.analytics).toEqual([]);
  expect(sent).toEqual(expected);
  expect(withdrawalLookups).toEqual([]);

  sent.length = 0;
  refuses = true;
  const refused = await call((rpc) =>
    rpc("PassesCheckout.refreshPurchaseStatus", {
      orderId,
      viewer: "site",
      provider: "nexi",
    })
  );
  expect(Exit.isFailure(refused)).toBe(true);
  expect(sent).toEqual(expected);
});

test("PassesCheckout.refreshPurchaseStatus returns recordedRefund only for opted-in site owners and derives contract kind from checked status", async () => {
  const cases = [
    {
      status: {
        orderId,
        tier: "open-space" as const,
        entryCount: 5 as const,
        status: "cancelled" as const,
        retryPath: undefined,
      },
      expectedKind: "entry-pack" as const,
    },
    {
      status: {
        orderId,
        tier: "reserved-desk" as const,
        entryCount: null,
        status: "paid" as const,
        paidAt: timestamp,
        validFrom,
        validUntil,
        gift: false as const,
      },
      expectedKind: "unlimited-pass" as const,
    },
  ];

  for (const { status, expectedKind } of cases) {
    withdrawalLookups.length = 0;
    nextStatus = status;
    nextWithdrawal = Effect.succeed(
      Option.some(
        contractWithdrawalFixture({
          contract: { kind: expectedKind, id: orderId },
          accountId,
          statementName: "Synthetic Name",
          refundAmount: recordedRefundAmount,
        })
      )
    );

    const exit = await call((rpc) =>
      rpc("PassesCheckout.refreshPurchaseStatus", {
        orderId,
        viewer: "site",
        provider: "nexi",
        includeRecordedWithdrawal: true,
      })
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.result.recordedRefund).toEqual(recordedRefundAmount);
      expect(
        Object.keys(exit.value.result.recordedRefund ?? {}).toSorted()
      ).toEqual(["currency", "exponent", "value"]);
    }
    expect(withdrawalLookups).toEqual([{ kind: expectedKind, id: orderId }]);
  }
});

test("PassesCheckout.refreshPurchaseStatus omits recordedRefund without opt-in, for buyer mode, for non-owners or inactive users, and on read failure", async () => {
  nextStatus = {
    orderId,
    tier: "open-space",
    entryCount: 10,
    status: "refunded",
  };
  nextWithdrawal = Effect.succeed(
    Option.some(
      contractWithdrawalFixture({
        contract: { kind: "entry-pack", id: orderId },
        accountId,
        refundAmount: recordedRefundAmount,
      })
    )
  );

  // Old client without opt-in
  const withoutOptIn = await call((rpc) =>
    rpc("PassesCheckout.refreshPurchaseStatus", {
      orderId,
      viewer: "site",
      provider: "nexi",
    })
  );
  expect(Exit.isSuccess(withoutOptIn)).toBe(true);
  if (Exit.isSuccess(withoutOptIn)) {
    expect("recordedRefund" in withoutOptIn.value.result).toBe(false);
  }
  expect(withdrawalLookups).toEqual([]);

  // Buyer mode cannot opt in via payload
  const buyerOptIn = await call((rpc) =>
    rpc("PassesCheckout.refreshPurchaseStatus", {
      orderId,
      viewer: "buyer",
      provider: "nexi",
      includeRecordedWithdrawal: true,
    })
  );
  expect(Exit.isSuccess(buyerOptIn)).toBe(true);
  if (Exit.isSuccess(buyerOptIn)) {
    expect("recordedRefund" in buyerOptIn.value.result).toBe(false);
  }
  expect(withdrawalLookups).toEqual([]);

  // Different logged-in holder
  activeSession = Effect.succeed(makeSession(otherAccountId));
  const differentUser = await call((rpc) =>
    rpc("PassesCheckout.refreshPurchaseStatus", {
      orderId,
      viewer: "site",
      provider: "nexi",
      includeRecordedWithdrawal: true,
    })
  );
  expect(Exit.isSuccess(differentUser)).toBe(true);
  if (Exit.isSuccess(differentUser)) {
    expect("recordedRefund" in differentUser.value.result).toBe(false);
  }

  // Deletion-pending user
  withdrawalLookups.length = 0;
  activeSession = Effect.fail(
    new CustomerAccountAccessError({
      reason: "link-required",
      linkReason: "deletion-requested",
    })
  );
  const deletingUser = await call((rpc) =>
    rpc("PassesCheckout.refreshPurchaseStatus", {
      orderId,
      viewer: "site",
      provider: "nexi",
      includeRecordedWithdrawal: true,
    })
  );
  expect(Exit.isSuccess(deletingUser)).toBe(true);
  if (Exit.isSuccess(deletingUser)) {
    expect("recordedRefund" in deletingUser.value.result).toBe(false);
  }
  expect(withdrawalLookups).toEqual([]);

  // Repository read failure leaves status working and discloses nothing
  activeSession = Effect.succeed(makeSession(accountId));
  nextWithdrawal = Effect.fail(
    new EffectDrizzleQueryError({
      query: "select",
      params: [],
      cause: new Error("host database unavailable"),
    })
  );
  const degraded = await call((rpc) =>
    rpc("PassesCheckout.refreshPurchaseStatus", {
      orderId,
      viewer: "site",
      provider: "nexi",
      includeRecordedWithdrawal: true,
    })
  );
  expect(Exit.isSuccess(degraded)).toBe(true);
  if (Exit.isSuccess(degraded)) {
    expect(degraded.value.result.status).toEqual({
      orderId,
      tier: "open-space",
      entryCount: 10,
      status: "refunded",
    });
    expect("recordedRefund" in degraded.value.result).toBe(false);
  }
});
