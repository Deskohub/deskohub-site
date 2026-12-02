import {
  type AdministrationDiscountMutationType,
  type CliMutationRequestIdType,
  CurrentAdministrationCaller,
  discountOperations,
  type LedgerOperationName,
} from "@deskohub/workspace-admin-api";
import { Effect } from "effect";
import type { OperationLedger } from "../administration/operation-port";
import type {
  DiscountMutationSettlement,
  DiscountRequestLedger,
} from "../discounts/admin/discount-operations.service";
import { discountMutationRecovery } from "./administration-mutation-recovery";
import {
  type AdministrationRequestLedger,
  StoredResult,
} from "./administration-request-ledger.service";
import { toOperationLedgerFailure } from "./cli-administration-operations";

type DiscountOperationRegistry =
  DiscountRequestLedger["Service"] extends OperationLedger<infer Ops>
    ? Ops
    : never;

/**
 * The result schema of each ledger operation, by name. Typed per name, so an
 * operation's name picks its own result schema.
 */
type DiscountResults = {
  readonly [Name in LedgerOperationName<DiscountOperationRegistry>]: DiscountOperationRegistry[Name]["output"];
};

const discountResults: DiscountResults = {
  mutateDiscounts: discountOperations.mutateDiscounts.output,
};

/**
 * Builds the administration API's discount ledger for each request: the caller's
 * channel keeps the request ID, so a retried request replays its first
 * result. The settlement's calendar refresh and customer-page revalidation
 * start best effort once a successful result is known, applied or
 * replayed; a failure settles nothing.
 */
export const makeCliDiscountRequestLedger =
  (
    ledger: AdministrationRequestLedger["Service"],
    settlement: DiscountMutationSettlement["Service"]
  ) =>
  (
    caller: CurrentAdministrationCaller["Service"],
    payload: {
      readonly requestId: CliMutationRequestIdType;
      readonly mutation: AdministrationDiscountMutationType;
    }
  ): DiscountRequestLedger["Service"] => ({
    applyOnce: (entry) =>
      ledger
        .applyOnceWithEffects({
          requestId: payload.requestId,
          mutation: payload.mutation,
          stored: StoredResult.unchanged(discountResults[entry.operation]),
          apply: entry.apply,
          afterSettled: settlement.start(payload.mutation),
          recovery: discountMutationRecovery,
        })
        .pipe(
          Effect.mapError(toOperationLedgerFailure),
          Effect.provideService(CurrentAdministrationCaller, caller)
        ),
  });
