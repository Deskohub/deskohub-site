import { tableReservationDetailsSchema } from "@deskohub/workspace-domain/features/reservation/table-reservation-product";

export { tableReservationDetailsSchema } from "@deskohub/workspace-domain/features/reservation/table-reservation-product";

import {
  getTableReservationProductIdentity,
  type TableReservationDetails,
} from "@deskohub/workspace-domain/features/reservation/table-reservation-pricing";
import type { StoredTableReservationDetails } from "@deskohub/workspace-domain/features/reservation/table-reservation-product";
import { Schema, SchemaGetter } from "effect";
import {
  defaultReservationBillingSelection,
  reservationBillingSelectionInputSchema,
} from "@/features/reservation/reservation-billing";
import { reservationCustomerSchema } from "@/features/reservation/reservation-contact";
import { isTableReservationInterval } from "./table-reservation-time";

export {
  getTableAdvertisedPriceReservation,
  getTableReservationDetails,
  getTableReservationProductIdentity,
  type TableReservationDetails,
  tableAdvertisedPriceReservationSchema,
} from "@deskohub/workspace-domain/features/reservation/table-reservation-pricing";

export {
  type StoredTableReservationDetails,
  storedTableReservationDetailsSchema,
} from "@deskohub/workspace-domain/features/reservation/table-reservation-product";

export const getStoredTableReservationDetails = (
  reservation: TableReservationDetails
): StoredTableReservationDetails =>
  getTableReservationProductIdentity(reservation);

import { normalizedTableReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";

export { normalizedTableReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";

export type NormalizedTableReservationOrder =
  typeof normalizedTableReservationOrderSchema.Type;

export const tableReservationOrderSchema = (defaultPhoneRegion: string) => {
  const inputSchema = Schema.Struct({
    ...tableReservationDetailsSchema.fields,
    ...reservationCustomerSchema(defaultPhoneRegion).fields,
    billing: reservationBillingSelectionInputSchema,
  }).check(
    Schema.makeFilter((reservation) => isTableReservationInterval(reservation))
  );
  return inputSchema.pipe(
    Schema.decodeTo(normalizedTableReservationOrderSchema, {
      decode: SchemaGetter.transform((reservation) => ({
        ...reservation,
        billing: reservation.billing ?? defaultReservationBillingSelection,
      })),
      encode: SchemaGetter.transform(Schema.decodeUnknownSync(inputSchema)),
    })
  );
};
