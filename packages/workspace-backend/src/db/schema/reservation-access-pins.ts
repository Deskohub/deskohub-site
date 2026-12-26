import type { IgloohomeDeviceId, IgloohomePinId } from "@deskohub/igloohome";
import type {
  ReservationAccessGrantId,
  ReservationAccessPinRetirementReason,
} from "@deskohub/workspace-domain/features/reservation-access/reservation-access";
import { reservationAccessPinRetirementReasons } from "@deskohub/workspace-domain/features/reservation-access/reservation-access";
import { sql } from "drizzle-orm";
import { check, index, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { instant } from "../instant";
import { postgresUuidV7 } from "../uuid-v7";
import { reservationAccessGrants } from "./reservation-access-grants";
import { quotedSqlList } from "./sql-list";

/**
 * Every PIN the lock provider issued for a booking, kept after the booking's
 * grant moves on to another one. The lock can't cancel a PIN: whatever the
 * grant's state, this one opens the door from `validFrom` to `validUntil`.
 * Never store the PIN itself here; the grant holds it only while it is in use.
 */
export const reservationAccessPins = pgTable(
  "reservation_access_pins",
  {
    id: text("id").primaryKey().default(postgresUuidV7),
    grantId: text("grant_id")
      .notNull()
      .$type<ReservationAccessGrantId>()
      .references(() => reservationAccessGrants.id, { onDelete: "cascade" }),
    deviceId: text("device_id").notNull().$type<IgloohomeDeviceId>(),
    providerCredentialId: text("provider_credential_id")
      .notNull()
      .$type<IgloohomePinId>(),
    /** The name staff find the PIN by in the Igloohome app. */
    accessName: text("access_name").notNull(),
    /** The whole hours the lock accepts the PIN, wider than the booked span. */
    validFrom: instant("valid_from").notNull(),
    validUntil: instant("valid_until").notNull(),
    issuedAt: instant("issued_at").notNull(),
    /** When Workspace stopped giving the booking this PIN. */
    retiredAt: instant("retired_at"),
    retirementReason:
      text("retirement_reason").$type<ReservationAccessPinRetirementReason>(),
  },
  (t) => [
    index("reservation_access_pins_grant_idx").on(t.grantId, t.issuedAt),
    uniqueIndex("reservation_access_pins_current_unique_idx")
      .on(t.grantId)
      .where(sql`${t.retiredAt} is null`),
    check(
      "reservation_access_pins_validity_check",
      sql`${t.validUntil} > ${t.validFrom}`
    ),
    check(
      "reservation_access_pins_retirement_check",
      sql`(${t.retiredAt} is null) = (${t.retirementReason} is null)`
    ),
    check(
      "reservation_access_pins_retirement_reason_check",
      sql`${t.retirementReason} in (${quotedSqlList(reservationAccessPinRetirementReasons)})`
    ),
  ]
);
