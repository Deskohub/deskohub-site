import type {
  AdministrationWithdrawalRetryResultType,
  AdministrationWorkspaceReservationIdType,
} from "@deskohub/workspace-admin-api";
import { toAdministrationWithdrawal } from "@deskohub/workspace-backend/features/administration/administration-withdrawal";
import { Data, Effect, Option } from "effect";
import { WithdrawalService } from "@/features/withdrawal/backend/withdrawal.service";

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
  return {
    outcome: answer.value.outcome,
    withdrawal: toAdministrationWithdrawal(answer.value.withdrawal),
  } satisfies AdministrationWithdrawalRetryResultType;
});
