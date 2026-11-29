import type { CustomerAccountAccessError } from "@deskohub/workspace-domain/features/account/customer-account";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Data } from "effect";
import type { SqlError } from "effect/sql";
import type { ReservationInviteeStorageError } from "../../reservation-invitees/backend/reservation-invitees.service";
import type { WorkspaceReservationDetailsMalformedError } from "./stored-reservation-details";

/**
 * The signed-in account, its customer link, the reservation, or the review
 * sandbox couldn't be read, so whether the visitor may see the reservation
 * is unknown.
 */
export class ReservationAuthorizationUnavailableError extends Data.TaggedError(
  "ReservationAuthorizationUnavailableError"
)<{
  readonly orderId: WorkspaceReservationId;
  readonly cause:
    | CustomerAccountAccessError
    | ReservationInviteeStorageError
    | EffectDrizzleQueryError
    | SqlError.SqlError
    | WorkspaceReservationDetailsMalformedError;
}> {}
