import { expect, test } from "bun:test";
import { DotyposUnavailable } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { AdministrationListSourceUnavailableError } from "@deskohub/workspace-domain/features/administration/provider-read-policy";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  AdminReservationsRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer, Option, Result } from "effect";
import { RpcTest } from "effect/rpc";
import { inMemoryAdministrationActionLog } from "../../shared/testing/administration-action-log-fixtures";
import {
  capturedCloudLog,
  crash,
  crashCauses,
  databaseFailure,
  databaseFailureCauses,
  expectFailureLogged,
} from "../../shared/testing/cloud-log-fixtures";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import {
  RequireAdministratorLive,
  WorkspaceSessionAuthority,
} from "../account/auth/rpc-session";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { WithdrawalService } from "../withdrawal/backend/withdrawal.service";
import { WithdrawalUnavailableError } from "../withdrawal/backend/withdrawal-recording";
import {
  adminReservationsRpcHandlersOver,
  postHogHistoryConfig,
} from "./admin-reservations-rpc-handlers";
import { AdministrationReservationReads } from "./administration-reservation-reads.service";
import { PostHogHistoryRuntimeConfig } from "./posthog-reservation-history";
import {
  ReservationAccessAdministration,
  ReservationAccessAdministrationError,
} from "./reservation-access-administration.service";
import {
  ReservationAdministrationError,
  ReservationAdministrationService,
} from "./reservation-administration.service";

const actionLog = inMemoryAdministrationActionLog();

const reservationId = workspaceReservationIdSchema.make(
  "reservation-synthetic"
);

type Scenario = {
  readonly caller?: "administrator" | "customer";
  readonly failing?: "dotypos" | "export-source" | "defect";
  readonly refusing?: boolean;
  readonly withdrawal?: "missing" | "unavailable";
};

const run = (
  scenario: Scenario,
  call: (
    client: Effect.Success<ReturnType<typeof makeClient>>
  ) => Effect.Effect<unknown, unknown>
) => {
  const calls: unknown[] = [];
  const log = capturedCloudLog();
  const reads = Layer.mock(AdministrationReservationReads)({
    listReservations: (input) => {
      calls.push({ list: input });
      return scenario.failing === "defect"
        ? Effect.die(crash())
        : Effect.succeed({
            items: [],
            page: 1,
            pageCount: 1,
            total: 0,
            dateFilterUnavailable: false,
            dateSortUnavailable: true,
          });
    },
    countReservationsNeedingAttention: () => Effect.succeed(5),
    countReservationsNeedingRefund: () =>
      scenario.failing === "dotypos"
        ? Effect.die(
            new DotyposUnavailable({
              operation: "listReservations",
              reason: "server",
              cause: databaseFailure(),
            })
          )
        : Effect.succeed(3),
    loadReservation: (id) => {
      calls.push({ load: id });
      return Effect.succeed(null);
    },
    findReservationId: (identifier) => {
      calls.push({ find: identifier });
      return Effect.succeed(reservationId);
    },
    exportReservations: () =>
      scenario.failing === "export-source"
        ? Effect.fail(
            new AdministrationListSourceUnavailableError({
              source: "booking-details",
              cause: databaseFailure(),
            })
          )
        : Effect.succeed([]),
  });
  const writes = {
    administration: Layer.mock(ReservationAdministrationService)({
      cancel: (input) => {
        calls.push({ cancel: input });
        return scenario.refusing
          ? Effect.fail(
              new ReservationAdministrationError({
                code: "not_cancellable",
                reason: "pending_payment",
                message: "Synthetic refusal",
                cause: databaseFailure(),
              })
            )
          : Effect.succeed({
              outcome: "cancelled" as const,
              email: "sent" as const,
              invoice: null,
            });
      },
      restore: (input) => {
        calls.push({ restore: input });
        return scenario.refusing
          ? Effect.fail(
              new ReservationAdministrationError({
                code: "not_restorable",
                reason: "refund_acknowledgement_required",
                refundedPayment: {
                  amount: { value: 12_100, exponent: 2, currency: "CZK" },
                  coverage: "full",
                },
                message: "Synthetic refusal",
              })
            )
          : Effect.die(crash());
      },
    }),
    access: Layer.mock(ReservationAccessAdministration)({
      mutate: (input) => {
        calls.push({ mutate: input });
        return Effect.fail(
          new ReservationAccessAdministrationError({
            reason: "invalid_state",
            message: "Synthetic refusal",
          })
        );
      },
    }),
    withdrawals: Layer.mock(WithdrawalService)({
      settleNow: (contract) => {
        calls.push({ settle: contract });
        return scenario.withdrawal === "unavailable"
          ? Effect.fail(
              new WithdrawalUnavailableError({ message: "Synthetic outage" })
            )
          : Effect.succeed(Option.none());
      },
    }),
  };
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () => ({
      user: {
        id: customerAccountIdSchema.make("synthetic-actor"),
        email: testEmailAddress("reservations-rpc-actor"),
        emailVerified: true,
        name: "Synthetic administrator",
        createdAt: new Date(0),
        updatedAt: new Date(0),
        deletionRequestedAt: null,
      },
    }),
  });
  const layer = Layer.mergeAll(
    adminReservationsRpcHandlersOver(reads, writes),
    RequireAdministratorLive.pipe(
      Layer.provide(
        Layer.merge(
          Layer.mock(AccountRoleGrants)({
            has: () => Effect.succeed(scenario.caller !== "customer"),
          }),
          actionLog.layer
        )
      )
    ),
    CallerContextLive.pipe(
      Layer.provide(
        Layer.merge(
          session,
          Layer.mock(ReviewAccounts)({
            isReviewAccount: () => Effect.succeed(false),
          })
        )
      )
    ),
    layerCallerContextClient({
      correlationId: crypto.randomUUID(),
      locale: "cs-CZ",
      clientAddress: Option.none(),
      userAgent: Option.none(),
      cookie: "__Secure-better-auth.session_token=synthetic-session",
    })
  );
  return Effect.runPromise(
    makeClient().pipe(
      Effect.flatMap((client) => Effect.result(call(client))),
      Effect.scoped,
      Effect.provide(Layer.merge(layer, log.layer))
    )
  ).then((result) => ({ result, calls, lines: log.lines }));
};

const makeClient = () =>
  RpcTest.makeClient(AdminReservationsRpcs, { flatten: true });

const successOf = (result: Result.Result<unknown, unknown>) =>
  Result.isSuccess(result) ? result.success : result;

test("lists reservations with the requested criteria and flags", async () => {
  const { result, calls } = await run({}, (client) =>
    client("AdminReservations.listReservations", {
      page: 2,
      status: "needs_attention",
      includePassDays: true,
    })
  );
  expect(successOf(result)).toMatchObject({
    total: 0,
    dateSortUnavailable: true,
  });
  expect(calls).toEqual([
    { list: { page: 2, status: "needs_attention", includePassDays: true } },
  ]);
});

test("answers an unknown reservation as null", async () => {
  const { result, calls } = await run({}, (client) =>
    client("AdminReservations.getReservation", { reservationId })
  );
  expect(successOf(result)).toBeNull();
  expect(calls).toEqual([{ load: reservationId }]);
});

test("finds a reservation by an administrator's identifier", async () => {
  const { result } = await run({}, (client) =>
    client("AdminReservations.findReservationId", { identifier: "ABC123" })
  );
  expect(successOf(result)).toBe(reservationId);
});

test("counts the reservations in each work queue", async () => {
  const attention = await run({}, (client) =>
    client("AdminReservations.countReservationsNeedingAttention", undefined)
  );
  expect(successOf(attention.result)).toBe(5);
  const refunds = await run({}, (client) =>
    client("AdminReservations.countReservationsNeedingRefund", undefined)
  );
  expect(successOf(refunds.result)).toBe(3);
});

test("reads Dotypos failures and defects as unavailable", async () => {
  for (const [failing, rpc, causes, call] of [
    [
      "dotypos",
      "AdminReservations.countReservationsNeedingRefund",
      ["Die", "DotyposUnavailable", ...databaseFailureCauses],
      (client: Effect.Success<ReturnType<typeof makeClient>>) =>
        client("AdminReservations.countReservationsNeedingRefund", undefined),
    ],
    [
      "defect",
      "AdminReservations.listReservations",
      crashCauses,
      (client: Effect.Success<ReturnType<typeof makeClient>>) =>
        client("AdminReservations.listReservations", {}),
    ],
  ] as const) {
    const { result, lines } = await run({ failing }, call);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AdminReservationsUnavailable" },
    });
    expectFailureLogged(lines, {
      rpc,
      answer: "AdminReservationsUnavailable",
      causes,
    });
  }
});

test("tells an incomplete export apart from an unavailable one", async () => {
  const { result, lines } = await run({ failing: "export-source" }, (client) =>
    client("AdminReservations.exportReservations", {})
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "AdminReservationExportUnavailable" },
  });
  expectFailureLogged(lines, {
    rpc: "AdminReservations.exportReservations",
    answer: "AdminReservationExportUnavailable",
    causes: [
      "AdministrationListSourceUnavailableError",
      ...databaseFailureCauses,
    ],
  });
});

test("refuses a caller without an administrator grant", async () => {
  const { result, calls } = await run({ caller: "customer" }, (client) =>
    client("AdminReservations.getReservation", { reservationId })
  );
  expect(Result.isFailure(result)).toBe(true);
  expect(calls).toEqual([]);
});

const historyEnvironment = (env: Record<string, string>) =>
  Effect.runPromise(
    Effect.map(
      PostHogHistoryRuntimeConfig,
      (config) => config.environment
    ).pipe(
      Effect.provide(
        postHogHistoryConfig.pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)))
        )
      )
    )
  );

test("queries PostHog history under the stage the container serves", async () => {
  expect(
    await historyEnvironment({
      WORKSPACE_DEPLOYMENT_STAGE: "production",
      POSTHOG_API_KEY: "synthetic-key",
    })
  ).toBe("production");
  expect(await historyEnvironment({ VERCEL_ENV: "preview" })).toBe("preview");
  expect(await historyEnvironment({})).toBe("development");
});

test("cancels as the gated administrator and returns the collected cache tags", async () => {
  const { result, calls } = await run({}, (client) =>
    client("AdminReservations.cancelReservation", {
      reservationId,
      sendCancellationEmail: true,
    })
  );
  expect(successOf(result)).toEqual({
    result: { outcome: "cancelled", email: "sent", invoice: null },
    invalidated: [],
  });
  expect(calls).toMatchObject([
    {
      cancel: {
        reservationId,
        sendCancellationEmail: true,
        actor: { administrator: { accountId: "synthetic-actor" } },
      },
    },
  ]);
});

test("keeps a refusal's code, reason and refunded payment across the wire", async () => {
  const cancelled = await run({ refusing: true }, (client) =>
    client("AdminReservations.cancelReservation", {
      reservationId,
      sendCancellationEmail: false,
    })
  );
  expect(cancelled.result).toMatchObject({
    failure: {
      _tag: "AdminReservationMutationRefused",
      code: "not_cancellable",
      reason: "pending_payment",
    },
  });
  // The refusal hides a failed read, which only the log can tell.
  expectFailureLogged(cancelled.lines, {
    rpc: "AdminReservations.cancelReservation",
    answer: "AdminReservationMutationRefused",
    causes: ["ReservationAdministrationError", ...databaseFailureCauses],
    severity: "WARNING",
  });
  const restored = await run({ refusing: true }, (client) =>
    client("AdminReservations.restoreReservation", {
      reservationId,
      acknowledgeRefundedPayment: false,
      sendRestorationEmail: false,
    })
  );
  expect(restored.result).toMatchObject({
    failure: {
      _tag: "AdminReservationMutationRefused",
      reason: "refund_acknowledgement_required",
      refundedPayment: { coverage: "full" },
    },
  });
  expect(restored.lines).toEqual([]);
});

test("reads a restore defect as unavailable", async () => {
  const { result, lines } = await run({}, (client) =>
    client("AdminReservations.restoreReservation", {
      reservationId,
      acknowledgeRefundedPayment: true,
      sendRestorationEmail: false,
    })
  );
  expect(result).toMatchObject({
    failure: { _tag: "AdminReservationsUnavailable" },
  });
  expectFailureLogged(lines, {
    rpc: "AdminReservations.restoreReservation",
    answer: "AdminReservationsUnavailable",
    causes: crashCauses,
  });
});

test("records the withdrawal settlement and tells a missing withdrawal apart", async () => {
  actionLog.reset();
  const missing = await run({ withdrawal: "missing" }, (client) =>
    client("AdminReservations.settleWithdrawal", { reservationId })
  );
  expect(missing.result).toMatchObject({
    failure: { _tag: "AdminReservationWithdrawalNotFound" },
  });
  expect(missing.calls).toEqual([
    { settle: { kind: "reservation", id: reservationId } },
  ]);
  // The gate records it once; the handler no longer records it again.
  expect(actionLog.actions()).toEqual([
    expect.objectContaining({
      operation: "administration.retryReservationWithdrawal",
      changedRecordId: reservationId,
      end: { outcome: "failed", failure: "AdminReservationWithdrawalNotFound" },
    }),
  ]);
  const unavailable = await run({ withdrawal: "unavailable" }, (client) =>
    client("AdminReservations.settleWithdrawal", { reservationId })
  );
  expect(unavailable.result).toMatchObject({
    failure: { _tag: "AdminReservationsUnavailable" },
  });
  expectFailureLogged(unavailable.lines, {
    rpc: "AdminReservations.settleWithdrawal",
    answer: "AdminReservationsUnavailable",
    causes: ["WithdrawalUnavailableError"],
  });
});

test("recovers access with the mutation for the named reservation", async () => {
  const { result, calls } = await run({}, (client) =>
    client("AdminReservations.mutateAccess", {
      reservationId,
      mutation: { kind: "retry-failed" },
    })
  );
  expect(result).toMatchObject({
    failure: { _tag: "AdminReservationAccessRefused", reason: "invalid_state" },
  });
  expect(calls).toEqual([{ mutate: { kind: "retry-failed", reservationId } }]);
});

test("refuses a reservation write from a customer", async () => {
  const { result, calls } = await run({ caller: "customer" }, (client) =>
    client("AdminReservations.cancelReservation", {
      reservationId,
      sendCancellationEmail: true,
    })
  );
  expect(result).toMatchObject({ failure: { _tag: "CallerForbidden" } });
  expect(calls).toEqual([]);
});
