import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Data, Effect } from "effect";
import { WorkspaceReservationRepository } from "../../../reservation/backend/workspace-reservation.repository";
import { PayState } from "./pay-state";

/**
 * The Pay state's order is missing or another account's. Both read as not
 * found, so a token never confirms that someone else's order exists.
 */
export class PayStateAuthorNotFoundError extends Data.TaggedError(
  "PayStateAuthorNotFoundError"
)<{
  readonly orderId: WorkspaceReservationId;
}> {}

/**
 * Opens a Pay state for the account that authored its order. Review-sandbox
 * holds never issue a Pay state token, so every token names a stored
 * reservation.
 */
export const requirePayStateAuthor = Effect.fn(
  "checkout.requirePayStateAuthor"
)(function* (input: {
  readonly payStateToken: string;
  readonly locale: Locale;
  readonly accountId: CustomerAccountId;
}) {
  const state = yield* PayState.open(input.payStateToken, {
    locale: input.locale,
  });
  const reservations = yield* WorkspaceReservationRepository;
  const reservation = yield* reservations.findById(state.orderId);
  if (reservation?.authorAccountId !== input.accountId) {
    return yield* new PayStateAuthorNotFoundError({ orderId: state.orderId });
  }
  return state;
});
