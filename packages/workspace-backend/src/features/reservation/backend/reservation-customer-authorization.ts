import type {
  CustomerAccountAccessError,
  CustomerAccountId,
} from "@deskohub/workspace-domain/features/account/customer-account";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Option } from "effect";
import type { LinkedCustomerAccount } from "../../account/customer-account";
import type { ReviewSandboxError } from "../../review-accounts/backend/review-sandbox-holds";
import type { WorkspaceReservationRepository } from "./workspace-reservation.repository";

export const unlessReservationAccountDenied = <A>(
  account: Effect.Effect<A, CustomerAccountAccessError>
) =>
  account.pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error.reason !== "unavailable",
      () => Effect.succeedNone
    )
  );

/** Applies the customer and author grants after any reservation capability. */
export const authorizeReservationCustomer = Effect.fnUntraced(
  function* (input: {
    readonly orderId: WorkspaceReservationId;
    readonly capability: Effect.Effect<boolean>;
    readonly author: boolean;
    readonly customer: boolean;
    readonly activeAccountId: Effect.Effect<
      CustomerAccountId,
      CustomerAccountAccessError
    >;
    readonly linkedAccount: Effect.Effect<
      LinkedCustomerAccount,
      CustomerAccountAccessError
    >;
    readonly findReservation: WorkspaceReservationRepository["Service"]["findById"];
    readonly isSandboxOrder: (input: {
      readonly accountId: CustomerAccountId;
      readonly orderId: WorkspaceReservationId;
    }) => Effect.Effect<boolean, ReviewSandboxError>;
  }) {
    if (yield* input.capability) return true;
    const accountId = yield* unlessReservationAccountDenied(
      input.activeAccountId
    );
    if (Option.isNone(accountId)) return false;
    const reservation = yield* input.findReservation(input.orderId);
    if (!reservation) {
      return (
        input.author &&
        (yield* input.isSandboxOrder({
          accountId: accountId.value,
          orderId: input.orderId,
        }))
      );
    }
    if (input.author && reservation.authorAccountId === accountId.value)
      return true;
    if (!input.customer) return false;
    const account = yield* unlessReservationAccountDenied(input.linkedAccount);
    return (
      Option.isSome(account) &&
      account.value.dotyposCustomerId === reservation.dotyposCustomerId
    );
  }
);
