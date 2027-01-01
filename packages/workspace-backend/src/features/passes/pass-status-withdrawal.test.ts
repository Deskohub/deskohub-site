import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  CustomerAccountAccessError,
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect, Layer, Option } from "effect";
import type { CustomerAccountSession } from "../account/auth/customer-account-session";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { contractWithdrawalFixture } from "../withdrawal/backend/contract-withdrawal.test-utils";
import { WithdrawalRepository } from "../withdrawal/backend/withdrawal.repository";
import type { WithdrawableContractRef } from "../withdrawal/withdrawable-contract";
import type { EntryPackStatus } from "./backend/entry-pack-status";
import { readPassStatusRecordedRefund } from "./pass-status-withdrawal";

const orderId = orderIdSchema.make("72823c14-d2de-4a19-94ec-8b70ad590242");
const buyerAccountId = customerAccountIdSchema.make("synthetic-pass-buyer");
const holderAccountId = customerAccountIdSchema.make("synthetic-pass-holder");
const refund: Money = { value: 45_000, exponent: 2, currency: "CZK" };
const validFrom = plainDateStringSchema.make("2026-06-10");
const validUntil = plainDateStringSchema.make("2026-07-10");
const paidAt = Temporal.Instant.from("2026-06-10T08:00:00Z");

const makeSession = (
  accountId: CustomerAccountId = buyerAccountId
): CustomerAccountSession => ({
  accountId,
  email: testEmailAddress("pass-status-withdrawal"),
  deletionRequested: false,
  displayName: "Synthetic Buyer",
  accountCreatedAt: Temporal.Instant.from("2026-01-01T00:00:00Z"),
  accountUpdatedAt: Temporal.Instant.from("2026-01-01T00:00:00Z"),
});

const entryPackDetails = {
  orderId,
  tier: "open-space" as const,
  entryCount: 5 as const,
};

const unlimitedDetails = {
  orderId,
  tier: "reserved-desk" as const,
  entryCount: null,
};

const eligibleStatuses = [
  {
    label: "paid entry-pack",
    status: {
      ...entryPackDetails,
      status: "paid",
      paidAt,
      validFrom,
      validUntil,
      gift: false,
    },
    expectedKind: "entry-pack",
  },
  {
    label: "paid unlimited-pass",
    status: {
      ...unlimitedDetails,
      status: "paid",
      paidAt,
      validFrom,
      validUntil,
      gift: false,
    },
    expectedKind: "unlimited-pass",
  },
  {
    label: "cancelled entry-pack",
    status: { ...entryPackDetails, status: "cancelled", retryPath: undefined },
    expectedKind: "entry-pack",
  },
  {
    label: "cancelled unlimited-pass",
    status: { ...unlimitedDetails, status: "cancelled", retryPath: undefined },
    expectedKind: "unlimited-pass",
  },
  {
    label: "refund_required entry-pack",
    status: {
      ...entryPackDetails,
      status: "refund_required",
      lateCapture: false,
    },
    expectedKind: "entry-pack",
  },
  {
    label: "refunded unlimited-pass",
    status: { ...unlimitedDetails, status: "refunded" },
    expectedKind: "unlimited-pass",
  },
  {
    label: "partially_refunded entry-pack",
    status: {
      ...entryPackDetails,
      status: "partially_refunded",
      refunded: { value: 15_000, exponent: 2, currency: "CZK" },
      refundPending: false,
    },
    expectedKind: "entry-pack",
  },
] as const satisfies readonly {
  readonly label: string;
  readonly status: EntryPackStatus;
  readonly expectedKind: "entry-pack" | "unlimited-pass";
}[];

const ineligibleStatuses: readonly {
  readonly label: string;
  readonly status: EntryPackStatus;
}[] = [
  { label: "sign_in", status: { status: "sign_in" } },
  { label: "not_found", status: { status: "not_found" } },
  {
    label: "pending",
    status: { ...entryPackDetails, status: "pending", paymentPage: undefined },
  },
  { label: "checking", status: { ...entryPackDetails, status: "checking" } },
  {
    label: "not_started",
    status: { ...entryPackDetails, status: "not_started" },
  },
  {
    label: "expired",
    status: { ...entryPackDetails, status: "expired", retryPath: undefined },
  },
  {
    label: "failed",
    status: { ...unlimitedDetails, status: "failed", retryPath: undefined },
  },
  {
    label: "granted",
    status: {
      ...unlimitedDetails,
      status: "granted",
      validFrom,
      validUntil,
      canOpenAccess: true,
    },
  },
  {
    label: "grant_cancelled",
    status: {
      ...unlimitedDetails,
      status: "grant_cancelled",
      validFrom,
      validUntil,
      canOpenAccess: false,
    },
  },
];

const runRead = (options: {
  readonly status: EntryPackStatus;
  readonly viewer: "buyer" | "site";
  readonly includeRecordedWithdrawal: true | undefined;
  readonly session: Effect.Effect<
    CustomerAccountSession,
    CustomerAccountAccessError
  >;
  readonly findByContract: (
    contract: WithdrawableContractRef
  ) => Effect.Effect<
    Option.Option<ReturnType<typeof contractWithdrawalFixture>>,
    EffectDrizzleQueryError
  >;
}) => {
  let sessionReads = 0;
  const lookups: WithdrawableContractRef[] = [];
  const layer = Layer.merge(
    Layer.mock(CurrentCustomerAccount, {
      requireActive: Effect.suspend(() => {
        sessionReads += 1;
        return options.session;
      }),
    }),
    Layer.mock(WithdrawalRepository, {
      findByContract: (contract) =>
        Effect.suspend(() => {
          lookups.push(contract);
          return options.findByContract(contract);
        }),
    })
  );
  return Effect.runPromise(
    readPassStatusRecordedRefund({
      status: options.status,
      viewer: options.viewer,
      includeRecordedWithdrawal: options.includeRecordedWithdrawal,
    }).pipe(
      Effect.provide(layer),
      Effect.map((result) => ({ result, sessionReads, lookups }))
    )
  );
};

describe("readPassStatusRecordedRefund", () => {
  test.each(eligibleStatuses)(
    "returns only Money for the verified owner on eligible $label status",
    async ({ status, expectedKind }) => {
      const { result, sessionReads, lookups } = await runRead({
        status,
        viewer: "site",
        includeRecordedWithdrawal: true,
        session: Effect.succeed(makeSession(buyerAccountId)),
        findByContract: (contract) =>
          Effect.succeed(
            Option.some(
              contractWithdrawalFixture({
                contract,
                accountId: buyerAccountId,
                statementName: "Synthetic Statement Name",
                refundAmount: refund,
              })
            )
          ),
      });

      expect(sessionReads).toBe(1);
      expect(lookups).toEqual([{ kind: expectedKind, id: orderId }]);
      expect(result).toEqual(refund);
      expect(Object.keys(result ?? {}).toSorted()).toEqual([
        "currency",
        "exponent",
        "value",
      ]);
    }
  );

  test.each(ineligibleStatuses)(
    "does not read session or repository on ineligible $label status",
    async ({ status }) => {
      const { result, sessionReads, lookups } = await runRead({
        status,
        viewer: "site",
        includeRecordedWithdrawal: true,
        session: Effect.succeed(makeSession(buyerAccountId)),
        findByContract: () =>
          Effect.succeed(
            Option.some(
              contractWithdrawalFixture({
                accountId: buyerAccountId,
                refundAmount: refund,
              })
            )
          ),
      });

      expect(result).toBeUndefined();
      expect(sessionReads).toBe(0);
      expect(lookups).toEqual([]);
    }
  );

  test("skips session and repository when opt-in is omitted or viewer is buyer", async () => {
    const status = eligibleStatuses[0].status;
    for (const input of [
      { viewer: "site" as const, includeRecordedWithdrawal: undefined },
      { viewer: "buyer" as const, includeRecordedWithdrawal: true as const },
      { viewer: "buyer" as const, includeRecordedWithdrawal: undefined },
    ]) {
      const { result, sessionReads, lookups } = await runRead({
        status,
        ...input,
        session: Effect.succeed(makeSession(buyerAccountId)),
        findByContract: () =>
          Effect.succeed(
            Option.some(
              contractWithdrawalFixture({
                accountId: buyerAccountId,
                refundAmount: refund,
              })
            )
          ),
      });
      expect(result).toBeUndefined();
      expect(sessionReads).toBe(0);
      expect(lookups).toEqual([]);
    }
  });

  test("discloses nothing to a different logged-in holder or bystander", async () => {
    const { result, lookups } = await runRead({
      status: eligibleStatuses[0].status,
      viewer: "site",
      includeRecordedWithdrawal: true,
      session: Effect.succeed(makeSession(holderAccountId)),
      findByContract: (contract) =>
        Effect.succeed(
          Option.some(
            contractWithdrawalFixture({
              contract,
              accountId: buyerAccountId,
              refundAmount: refund,
            })
          )
        ),
    });

    expect(lookups).toEqual([{ kind: "entry-pack", id: orderId }]);
    expect(result).toBeUndefined();
  });

  test.each([
    {
      label: "unsigned / missing user",
      failure: new CustomerAccountAccessError({ reason: "unauthenticated" }),
    },
    {
      label: "unverified email user",
      failure: new CustomerAccountAccessError({ reason: "unverified-email" }),
    },
    {
      label: "deletion-pending / deleted user",
      failure: new CustomerAccountAccessError({
        reason: "link-required",
        linkReason: "deletion-requested",
      }),
    },
    {
      label: "unavailable session",
      failure: new CustomerAccountAccessError({
        reason: "unavailable",
        diagnostic: "authentication.session.api-error",
      }),
    },
  ])(
    "discloses nothing and skips repository for $label",
    async ({ failure }) => {
      const { result, sessionReads, lookups } = await runRead({
        status: eligibleStatuses[0].status,
        viewer: "site",
        includeRecordedWithdrawal: true,
        session: Effect.fail(failure),
        findByContract: () =>
          Effect.succeed(
            Option.some(
              contractWithdrawalFixture({
                accountId: buyerAccountId,
                refundAmount: refund,
              })
            )
          ),
      });

      expect(result).toBeUndefined();
      expect(sessionReads).toBe(1);
      expect(lookups).toEqual([]);
    }
  );

  test("returns undefined when no withdrawal is recorded", async () => {
    const { result, lookups } = await runRead({
      status: eligibleStatuses[1].status,
      viewer: "site",
      includeRecordedWithdrawal: true,
      session: Effect.succeed(makeSession(buyerAccountId)),
      findByContract: () => Effect.succeed(Option.none()),
    });

    expect(lookups).toEqual([{ kind: "unlimited-pass", id: orderId }]);
    expect(result).toBeUndefined();
  });

  test("degrades cleanly to undefined when repository read fails or dies", async () => {
    for (const findByContract of [
      () =>
        Effect.fail(
          new EffectDrizzleQueryError({
            query: "select",
            params: [],
            cause: new Error("host database unavailable"),
          })
        ),
      () => Effect.die(new Error("unexpected repository defect")),
    ]) {
      const { result } = await runRead({
        status: eligibleStatuses[2].status,
        viewer: "site",
        includeRecordedWithdrawal: true,
        session: Effect.succeed(makeSession(buyerAccountId)),
        findByContract,
      });
      expect(result).toBeUndefined();
    }
  });
});
