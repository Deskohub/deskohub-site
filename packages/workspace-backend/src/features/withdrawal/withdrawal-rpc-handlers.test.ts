import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { CurrentCustomerSession } from "@deskohub/workspace-customer-api";
import {
  CustomerAccountAccessError,
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { withdrawalIdSchema } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import type { WithdrawalQuote } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-read-model";
import { currencyCZK } from "@deskohub/workspace-domain/shared/money/currencies";
import {
  layerCallerContextClient,
  RequireCustomer,
  WithdrawalRpcs,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import { unusedWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { QueuePublisher } from "../../shared/backend/queue/queue-publisher";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { contractWithdrawalFixture } from "./backend/contract-withdrawal.test-utils";
import {
  WithdrawalNameRequiredError,
  WithdrawalRecording,
  WithdrawalRefundChangedError,
  WithdrawalRefusedError,
  WithdrawalUnavailableError,
} from "./backend/withdrawal-recording";
import { makeWithdrawalRpcHandlers } from "./withdrawal-rpc-handlers";

const accountId = Schema.decodeSync(customerAccountIdSchema)(
  "synthetic-account"
);
const receiptEmail = testEmailAddress("withdrawal-rpc");
const contract = {
  kind: "entry-pack",
  id: "72823c14-d2de-4a19-94ec-8b70ad590242",
} as const;
const quote: WithdrawalQuote = {
  contractId: contract.id,
  contractLabel: "Entry pack · 10 entries · Open Space",
  customerName: null,
  receiptEmail,
  paidAmount: currencyCZK(120_000),
  refundAmount: currencyCZK(80_000),
  refundBasis: { kind: "partial", unit: "entry", unstarted: 4, total: 6 },
  refundTermsKey: "terms",
  periodEndsAt: Temporal.Instant.from("2026-06-15T08:00:00Z"),
};
const submittedAt = Temporal.Instant.from("2026-06-02T08:00:00Z");
const withdrawalId = withdrawalIdSchema.make(
  "0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11"
);

const makeWithdrawalClient = () => RpcTest.makeClient(WithdrawalRpcs);

type Seen = { accountId?: CustomerAccountId; locale?: string };

const harness = (recording: (seen: Seen) => WithdrawalRecording["Service"]) => {
  const seen: Seen = {};
  const handlers = makeWithdrawalRpcHandlers(
    Layer.succeed(WithdrawalRecording, recording(seen))
  );
  const customer = Layer.succeed(RequireCustomer, (effect) =>
    Effect.provideService(effect, CurrentCustomerSession, {
      accountId,
      email: receiptEmail,
      locale: null,
    })
  );
  const call = <A, E>(
    use: (
      client: Effect.Success<ReturnType<typeof makeWithdrawalClient>>
    ) => Effect.Effect<A, E>
  ) =>
    Effect.runPromiseExit(
      makeWithdrawalClient().pipe(
        Effect.flatMap(use),
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            handlers,
            customer,
            CallerContextLive,
            layerCallerContextClient({
              correlationId: crypto.randomUUID(),
              locale: "cs-CZ",
              clientAddress: Option.none(),
              userAgent: Option.none(),
            })
          ).pipe(
            Layer.provide(
              Layer.merge(
                unusedWorkspaceDatabase,
                Layer.mock(QueuePublisher, {})
              )
            )
          )
        )
      )
    );
  return { call, seen };
};

const unused = () => Effect.die("unused");

describe("withdrawal RPCs", () => {
  test("quotes for the verified session's account in the caller locale", async () => {
    const { call, seen } = harness((seen) => ({
      quote: (input) =>
        Effect.sync(() => {
          seen.accountId = input.accountId;
          seen.locale = input.locale;
          return quote;
        }),
      record: unused,
    }));
    const exit = await call((client) =>
      client["Withdrawals.quote"]({ contract })
    );
    expect(exit._tag).toBe("Success");
    if (exit._tag === "Success") {
      expect(exit.value).toEqual({
        status: "available",
        quote: { ...quote, periodEndsAt: "2026-06-15T08:00:00Z" },
      });
    }
    expect(seen).toEqual({ accountId, locale: "cs-CZ" });
  });

  test("answers a refusal as an outcome", async () => {
    const { call } = harness(() => ({
      quote: () =>
        Effect.fail(new WithdrawalRefusedError({ reason: "period_ended" })),
      record: unused,
    }));
    const exit = await call((client) =>
      client["Withdrawals.quote"]({ contract })
    );
    expect(exit).toMatchObject({
      _tag: "Success",
      value: { status: "refused", reason: "period_ended" },
    });
  });

  test("tells the website whether this submission recorded the withdrawal", async () => {
    const { call } = harness(() => ({
      quote: unused,
      record: () =>
        Effect.succeed({
          withdrawal: contractWithdrawalFixture({
            id: withdrawalId,
            submittedAt,
            refundAmount: quote.refundAmount,
          }),
          recorded: true,
          receiptEmail,
        }),
    }));
    const exit = await call((client) =>
      client["Withdrawals.record"]({
        contract,
        refundTermsKey: "terms",
      })
    );
    expect(exit).toMatchObject({
      _tag: "Success",
      value: {
        result: {
          status: "withdrawn",
          recorded: true,
          receipt: {
            withdrawalId,
            submittedAt: "2026-06-02T08:00:00Z",
            refundAmount: quote.refundAmount,
            receiptEmail,
          },
        },
        invalidated: [],
      },
    });
  });

  test.each([
    [new WithdrawalNameRequiredError(), { status: "name_required" }],
    [
      new WithdrawalRefundChangedError({ quote }),
      {
        status: "refund_changed",
        quote: { ...quote, periodEndsAt: "2026-06-15T08:00:00Z" },
      },
    ],
    [
      new WithdrawalRefusedError({ reason: "already_withdrawn" }),
      { status: "refused", reason: "already_withdrawn" },
    ],
  ] as const)("answers %p as an outcome", async (error, outcome) => {
    const { call } = harness(() => ({
      quote: unused,
      record: () => Effect.fail(error),
    }));
    const exit = await call((client) =>
      client["Withdrawals.record"]({ contract })
    );
    expect(exit).toMatchObject({
      _tag: "Success",
      value: { result: outcome, invalidated: [] },
    });
  });

  test("an account refusal answers as the account's refusal", async () => {
    const { call } = harness(() => ({
      quote: () =>
        Effect.fail(
          new CustomerAccountAccessError({ reason: "unverified-email" })
        ),
      record: unused,
    }));
    const exit = await call((client) =>
      client["Withdrawals.quote"]({ contract })
    );
    expect(JSON.stringify(exit)).toContain("AccountAccessRefused");
    expect(JSON.stringify(exit)).toContain("unverified-email");
  });

  test("a ledger failure answers as an unavailable withdrawal", async () => {
    const { call } = harness(() => ({
      quote: unused,
      record: () =>
        Effect.fail(
          new WithdrawalUnavailableError({ message: "ledger", cause: null })
        ),
    }));
    const exit = await call((client) =>
      client["Withdrawals.record"]({ contract })
    );
    expect(JSON.stringify(exit)).toContain("WithdrawalUnavailable");
  });
});
