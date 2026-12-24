import { Schema } from "effect";

export const reservationAccessGrantIdSchema = Schema.NonEmptyString.pipe(
  Schema.brand("ReservationAccessGrantId")
).annotate({
  identifier: "ReservationAccessGrantId",
  description: "Opaque identifier for a reservation access issuance ledger.",
});
export type ReservationAccessGrantId =
  typeof reservationAccessGrantIdSchema.Type;

export const reservationAccessGrantStates = [
  "pending",
  "provisioning",
  "issued",
  "expired",
  "uncertain",
  "failed",
] as const;
export type ReservationAccessGrantState =
  (typeof reservationAccessGrantStates)[number];

/**
 * Why Workspace stopped giving a booking a PIN. The lock can't cancel a PIN,
 * so a retired one keeps opening the door until its lock hours end.
 *
 * - `booking_moved`: the booking moved to hours the PIN doesn't cover.
 * - `booking_cancelled`: the booking was cancelled, in Workspace or Dotypos.
 * - `lock_changed`: Workspace now issues PINs for another lock.
 * - `issue_unclear`: the PIN's own request ended without a clear answer.
 */
export const reservationAccessPinRetirementReasons = [
  "booking_moved",
  "booking_cancelled",
  "lock_changed",
  "issue_unclear",
] as const;
export type ReservationAccessPinRetirementReason =
  (typeof reservationAccessPinRetirementReasons)[number];

/**
 * Each reason a grant becomes `uncertain`, stored as its failure code, with
 * why the PIN it held, if any, went out of use.
 */
export const reservationAccessUncertaintyRetirements = {
  dotypos_reservation_cancelled: "booking_cancelled",
  dotypos_reservation_ended: "booking_moved",
  "reservation-ended": "booking_moved",
  "unrepresentable-interval": "booking_moved",
  invalid_replacement_interval: "booking_moved",
  reservation_access_device_changed: "lock_changed",
  issued_credential_storage_failed: "issue_unclear",
  provider_outcome_ambiguous: "issue_unclear",
  stale_provisioning: "issue_unclear",
} as const satisfies Record<string, ReservationAccessPinRetirementReason>;
export type ReservationAccessUncertaintyCode =
  keyof typeof reservationAccessUncertaintyRetirements;

export const reservationAccessProvisioningStaleAfterMilliseconds = 60_000;

export const isReservationAccessProvisioningStale = (
  grant: Pick<ReservationAccessGrant, "state" | "provisioningStartedAt">,
  now = Temporal.Now.instant()
) =>
  grant.state === "provisioning" &&
  grant.provisioningStartedAt !== null &&
  Temporal.Instant.compare(
    grant.provisioningStartedAt,
    now.subtract({
      milliseconds: reservationAccessProvisioningStaleAfterMilliseconds,
    })
  ) <= 0;

/**
 * Igloohome access name for a grant's credential. Operators find a credential
 * in the Igloohome app by this name, so it stays unique per grant, and it
 * carries no reservation or customer identifier because Igloohome processes it
 * outside the EU.
 */
export const makeReservationAccessName = (grantId: ReservationAccessGrantId) =>
  `Deskohub ${grantId}`;

/**
 * The name of the grant's Igloohome credential: the stored name of its latest
 * request, or the name its first request will use. A grant without a stored
 * name was created by a deployment that predates stored names, which named its
 * credential `Deskohub <reservation-id>`.
 */
export const getReservationAccessName = (
  grant: Pick<ReservationAccessGrant, "reservationId" | "accessName">
) => grant.accessName ?? `Deskohub ${grant.reservationId}`.slice(0, 60);

export interface ReservationAccessGrant {
  readonly id: ReservationAccessGrantId;
  readonly reservationId: string;
  readonly provider: string;
  readonly credentialType: string;
  readonly deviceId: string;
  readonly state: ReservationAccessGrantState;
  readonly providerCredentialId: string | null;
  /**
   * Name sent with the latest Igloohome request, or the name the first request
   * will use. Null on grants created before names were stored.
   */
  readonly accessName: string | null;
  readonly accessStartsAt: Temporal.Instant;
  readonly accessEndsAt: Temporal.Instant;
  readonly provisioningStartedAt: Temporal.Instant | null;
  readonly issuedAt: Temporal.Instant | null;
  readonly failedAt: Temporal.Instant | null;
  readonly failureCode: string | null;
  readonly createdAt: Temporal.Instant;
  readonly updatedAt: Temporal.Instant;
}

/**
 * What restoring a cancelled reservation does with its door access.
 *
 * - `not_needed`: the reservation has ended, so its grant stays as it is.
 * - `issue`: fresh access is issued once the reservation is confirmed again.
 *   Cancellation expires a provisioning, issued or uncertain grant and forgets
 *   its code, and a reservation without a grant never had a credential. A
 *   credential still at the lock opens it only within the same reservation's
 *   hours.
 * - `uncertain`: the provider may hold a credential Workspace can't account
 *   for, so the restore must stop. `issued`, `provisioning` and `uncertain`
 *   grants may hold one, and so may `pending` and `failed` ones: replacing an
 *   issued grant for new hours resets it to `pending` while the replaced
 *   credential stays live, and cancellation leaves both states as they are.
 */
export type RestoredReservationAccess = "not_needed" | "issue" | "uncertain";

const restoredAccessByGrantState = {
  expired: "issue",
  pending: "uncertain",
  failed: "uncertain",
  issued: "uncertain",
  provisioning: "uncertain",
  uncertain: "uncertain",
} as const satisfies Record<
  ReservationAccessGrantState,
  RestoredReservationAccess
>;

export const getRestoredReservationAccess = (
  grant: Pick<ReservationAccessGrant, "state"> | null,
  reservation: { readonly reservedUntil: Temporal.Instant },
  now: Temporal.Instant
): RestoredReservationAccess => {
  if (Temporal.Instant.compare(now, reservation.reservedUntil) >= 0) {
    return "not_needed";
  }
  return grant ? restoredAccessByGrantState[grant.state] : "issue";
};
