import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AccountAccessRefused,
  BackendUnavailable,
  WithdrawalUnavailable,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Exit, Layer } from "effect";
import { CurrentWorkspaceRequestHeaders } from "@/shared/backend/workspace-request-context";

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type WithdrawalClient = Pick<RpcClient, "quoteWithdrawal" | "recordWithdrawal">;

const receiptEmail = testEmailAddress("withdrawal-transport");
const money = { value: 80_000, exponent: 2, currency: "CZK" } as const;
const quote = {
  contractId: "reservation-1",
  contractLabel: "Synthetic reservation",
  customerName: null,
  receiptEmail,
  paidAmount: money,
  refundAmount: money,
  refundBasis: { kind: "full" },
  refundTermsKey: "terms",
  periodEndsAt: "2026-06-15T08:00:00Z",
} as const;
const receipt = {
  withdrawalId: "withdrawal-1",
  submittedAt: "2026-06-02T08:00:00Z",
  refundAmount: money,
  receiptEmail,
} as const;

const quoteWithdrawal = mock<WithdrawalClient["quoteWithdrawal"]>(() =>
  Effect.succeed({ status: "available", quote })
);
const invalidated = [workspaceCacheTags.reservationRecords];
const recordWithdrawal = mock<WithdrawalClient["recordWithdrawal"]>(() =>
  Effect.succeed({
    result: { status: "withdrawn", recorded: true, receipt },
    invalidated,
  })
);
const update = mock((_tag: string) => undefined);
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  revalidateTag: mock(() => undefined),
  updateTag: update,
}));
const remote = mock(
  (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: WithdrawalClient) => Effect.Effect<unknown, unknown>
  ) => run({ quoteWithdrawal, recordWithdrawal })
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));

const settleRecorded = mock(() => Effect.void);
const serviceModule = await import("./withdrawal.service");
const unused = () => Effect.die("unused");
mock.module("./withdrawal.service", () => ({
  ...serviceModule,
  WithdrawalService: Object.assign(
    class extends serviceModule.WithdrawalService {},
    {
      Live: Layer.succeed(serviceModule.WithdrawalService, {
        quote: unused,
        withdraw: unused,
        settleRecorded,
        settleNow: unused,
        settleQueued: unused,
        settleDue: unused,
      }),
    }
  ),
}));

const { quoteWithdrawalWithTransport, withdrawWithTransport } = await import(
  "./withdrawal-transport.server"
);

const withRequest = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          VERCEL_ENV: "production",
          WORKSPACE_ACCOUNT_TRANSPORT: "rpc",
        })
      )
    )
  );
const contract = { kind: "reservation", id: "reservation-1" } as const;

test("quotes remotely and answers the backend's outcome", async () => {
  const result = await Effect.runPromise(
    withRequest(quoteWithdrawalWithTransport("cs-CZ", contract))
  );
  expect(result).toEqual({ status: "available", quote });
  expect(quoteWithdrawal).toHaveBeenCalledWith({ contract });
});

test("settles the withdrawal the backend recorded for this submission", async () => {
  settleRecorded.mockClear();
  update.mockClear();
  const result = await Effect.runPromise(
    withRequest(
      withdrawWithTransport("cs-CZ", contract, { refundTermsKey: "terms" })
    )
  );
  expect(result).toEqual({ status: "withdrawn", receipt });
  expect(update.mock.calls).toEqual(invalidated.map((tag) => [tag]));
  expect(recordWithdrawal).toHaveBeenLastCalledWith({
    contract,
    refundTermsKey: "terms",
  });
  expect(settleRecorded).toHaveBeenCalledWith({
    contract,
    receiptEmail,
    submittedAt: Temporal.Instant.from(receipt.submittedAt),
  });
});

test("leaves a repeated submission's settlement to its own run", async () => {
  settleRecorded.mockClear();
  recordWithdrawal.mockImplementationOnce(() =>
    Effect.succeed({
      result: { status: "withdrawn", recorded: false, receipt },
      invalidated: [],
    })
  );
  await Effect.runPromise(
    withRequest(
      withdrawWithTransport("cs-CZ", contract, { refundTermsKey: "terms" })
    )
  );
  expect(settleRecorded).not.toHaveBeenCalled();
});

test("answers a refusal without settling", async () => {
  settleRecorded.mockClear();
  recordWithdrawal.mockImplementationOnce(() =>
    Effect.succeed({ result: { status: "name_required" }, invalidated: [] })
  );
  const result = await Effect.runPromise(
    withRequest(withdrawWithTransport("cs-CZ", contract, {}))
  );
  expect(result).toEqual({ status: "name_required" });
  expect(settleRecorded).not.toHaveBeenCalled();
});

test("keeps the receipt when the settlement can't start now", async () => {
  settleRecorded.mockImplementationOnce(() =>
    Effect.fail(
      new serviceModule.WithdrawalUnavailableError({
        message: "ledger",
        cause: null,
      })
    )
  );
  const result = await Effect.runPromise(
    withRequest(
      withdrawWithTransport("cs-CZ", contract, { refundTermsKey: "terms" })
    )
  );
  expect(result).toEqual({ status: "withdrawn", receipt });
});

test.each([
  {
    error: new AccountAccessRefused({ reason: "unverified-email" }),
    expected: "unverified-email",
  },
  {
    error: new WithdrawalUnavailable(),
    expected: "WithdrawalUnavailableError",
  },
  {
    error: new BackendUnavailable({ reason: "protocol" }),
    expected: "WithdrawalUnavailableError",
  },
])("maps a remote $error._tag failure", async ({ error, expected }) => {
  quoteWithdrawal.mockImplementationOnce(() => Effect.fail(error));
  const exit = await Effect.runPromiseExit(
    withRequest(quoteWithdrawalWithTransport("cs-CZ", contract))
  );
  expect(Exit.isFailure(exit)).toBe(true);
  const failure = Exit.isFailure(exit) ? JSON.stringify(exit.cause) : "";
  expect(failure).toContain(expected);
});
