import type {
  AdministrationWithdrawalRetryResultType,
  AdministrationWorkspaceReservationIdType,
} from "@deskohub/workspace-admin-api";
import { reportAnswer } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import { Data, Effect, Option } from "effect";
import { WithdrawalService } from "../withdrawal/backend/withdrawal.service";
import { toAdministrationWithdrawal } from "./administration-withdrawal";

/** The reservation has no customer withdrawal to retry. */
export class ReservationWithdrawalNotFoundError extends Data.TaggedError(
  "ReservationWithdrawalNotFoundError"
) {}

export const retryReservationWithdrawal = Effect.fn(
  "administration.retry-reservation-withdrawal"
)(function* (reservationId: AdministrationWorkspaceReservationIdType) {
  const withdrawals = yield* WithdrawalService;
  const answer = yield* withdrawals.settleNow({
    kind: "reservation",
    id: reservationId,
  });
  if (Option.isNone(answer)) {
    return yield* new ReservationWithdrawalNotFoundError();
  }
  yield* reportAnswer(answer.value.outcome, {
    settled: "changed",
    already_settled: "unchanged",
    in_progress: "pending",
    // A step that failed is tried again on a schedule until it's done.
    failed: "pending",
  });
  return {
    outcome: answer.value.outcome,
    withdrawal: toAdministrationWithdrawal(answer.value.withdrawal),
  } satisfies AdministrationWithdrawalRetryResultType;
});
