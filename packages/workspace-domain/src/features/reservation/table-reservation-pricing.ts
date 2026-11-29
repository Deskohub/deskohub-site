import { Schema } from "effect";
import { tableReservationKind } from "./reservation-kind";
import {
  tableReservationDetailsSchema,
  type WorkspaceTableProductIdentity,
  workspaceTableProductIdentitySchema,
} from "./table-reservation-product";
import {
  getTableReservationDurationMinutes,
  isTableReservationInterval,
} from "./table-reservation-time";

export type TableReservationDetails = typeof tableReservationDetailsSchema.Type;

export const tableAdvertisedPriceReservationSchema = Schema.Struct({
  kind: tableReservationDetailsSchema.fields.kind,
  details: tableReservationDetailsSchema.check(
    Schema.makeFilter((reservation) => isTableReservationInterval(reservation))
  ),
});

export type TableAdvertisedPriceReservation =
  typeof tableAdvertisedPriceReservationSchema.Type;

export const tableAdvertisedPriceReservationEquals = Schema.toEquivalence(
  tableAdvertisedPriceReservationSchema
);

export const getTableReservationDetails = ({
  kind,
  seats,
  startsAt,
  endsAt,
}: TableReservationDetails): TableReservationDetails => ({
  kind,
  seats,
  startsAt,
  endsAt,
});

export const getTableAdvertisedPriceReservation = (
  reservation: TableReservationDetails
): TableAdvertisedPriceReservation => ({
  kind: reservation.kind,
  details: getTableReservationDetails(reservation),
});

export const getTableReservationProductIdentity = (
  reservation: TableReservationDetails
): WorkspaceTableProductIdentity =>
  workspaceTableProductIdentitySchema.make({
    kind: tableReservationKind,
    seats: reservation.seats,
    durationMinutes: getTableReservationDurationMinutes(reservation),
  });
