import { afterEach, expect, mock, test } from "bun:test";
import { DotyposService } from "@deskohub/dotypos";
import { Cause, Effect, Exit, Layer } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import { makeRecordingWorkspaceDatabase } from "../../../db/recording-database.test-utils";
import { OrderPaymentHandlers } from "../../checkout/backend/payment/order-payment-handlers.service";
import { PaymentProviders } from "../../checkout/backend/payment/payment-provider";
import { PaymentRefundService } from "../../checkout/backend/payment/payment-refund.service";
import { ProviderPaymentFinalizationService } from "../../checkout/backend/payment/provider-payment-finalization.service";
import { WorkspaceReservationRepository } from "../../reservation/backend/workspace-reservation.repository";
import { OpenSpaceTableMoves } from "../../team-table/backend/open-space-table-moves";
import { TeamTableHoldClaims } from "../../team-table/backend/team-table-hold-claims";
import { PassReservationCanceller } from "../admin/pass-reservation-canceller";
import { runPassPurchaseReconciliation } from "./pass-purchase-reconciliation";
import { PassDayMoves } from "./unlimited-pass-day-moves";

const reseat = mock(
  (_limit: number): Effect.Effect<number> => Effect.succeed(1)
);
const moveTables = mock(
  (_limit: number): Effect.Effect<number> => Effect.succeed(2)
);

afterEach(() => {
  reseat.mockReset();
  moveTables.mockReset();
  reseat.mockImplementation(() => Effect.succeed(1));
  moveTables.mockImplementation(() => Effect.succeed(2));
});

const reconcile = async (failedQueries = 0) => {
  const database = await makeRecordingWorkspaceDatabase();
  database.failNextQueriesWith(new Error("connection lost"), failedQueries);
  const exit = await Effect.runPromise(
    runPassPurchaseReconciliation({
      now: Temporal.Instant.from("2027-03-10T09:00:00Z"),
      limit: 15,
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(PassDayMoves, { reconcile: reseat }),
          Layer.mock(OpenSpaceTableMoves, { reconcile: moveTables }),
          Layer.mock(TeamTableHoldClaims, {}),
          Layer.mock(WorkspaceReservationRepository, {}),
          Layer.mock(WorkspaceDatabaseAdvisoryLock, {}),
          Layer.mock(DotyposService, {}),
          Layer.mock(PassReservationCanceller, {}),
          Layer.mock(PaymentProviders, {
            activeProviders: [],
            forAttempt: (provider) => {
              throw new Error(`Unexpected ${provider} payment attempt`);
            },
          }),
          Layer.mock(PaymentRefundService, {}),
          Layer.mock(ProviderPaymentFinalizationService, {}),
          Layer.succeed(
            OrderPaymentHandlers,
            OrderPaymentHandlers.make({}, () => Effect.succeed(undefined))
          ),
          database.layer
        )
      ),
      Effect.exit
    )
  );
  const ran = (table: string) =>
    database.statements.some(({ sql }) => sql.includes(`from "${table}"`));
  return {
    exit,
    teamTableHoldsRead: ran("workspace_reservations"),
    passChangesRead: ran("pass_administration_changes"),
  };
};

const failures = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";

test("runs the later clean-up steps after an earlier one fails, and still fails", async () => {
  reseat.mockImplementation(() => Effect.die(new Error("seat move failed")));
  moveTables.mockImplementation(() =>
    Effect.die(new Error("table move failed"))
  );

  const { exit, ...ran } = await reconcile();

  expect(moveTables).toHaveBeenCalledTimes(1);
  expect(ran).toEqual({ teamTableHoldsRead: true, passChangesRead: true });
  expect(failures(exit)).toContain("seat move failed");
  expect(failures(exit)).toContain("table move failed");
});

test("moves tables and releases Team Table holds after a pass step loses the database", async () => {
  const { exit, ...ran } = await reconcile(1);

  expect(reseat).toHaveBeenCalledTimes(1);
  expect(moveTables).toHaveBeenCalledTimes(1);
  expect(ran).toEqual({ teamTableHoldsRead: true, passChangesRead: true });
  expect(Exit.isFailure(exit)).toBe(true);
});

test("counts what each step checked when all succeed", async () => {
  const { exit } = await reconcile();

  expect(exit).toMatchObject({
    _tag: "Success",
    value: {
      releasesChecked: 0,
      reseatsChecked: 1,
      openSpaceMoveBatchesChecked: 2,
      changesChecked: 0,
    },
  });
});
