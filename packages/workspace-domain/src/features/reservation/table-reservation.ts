import { tableReservationDetailsSchema } from "./table-reservation-product";

export { tableReservationDetailsSchema } from "./table-reservation-product";

import { Schema, SchemaGetter } from "effect";
import {
  defaultReservationBillingSelection,
  reservationBillingSelectionInputSchema,
} from "../accounting/reservation-billing-selection.i18n";
import { reservationCustomerSchema } from "./reservation-contact.i18n";
import {
  getTableReservationProductIdentity,
  type TableReservationDetails,
} from "./table-reservation-pricing";
import type { StoredTableReservationDetails } from "./table-reservation-product";
import { isTableReservationInterval } from "./table-reservation-time";

export {
  getTableAdvertisedPriceReservation,
  getTableReservationDetails,
  getTableReservationProductIdentity,
  type TableReservationDetails,
  tableAdvertisedPriceReservationSchema,
} from "./table-reservation-pricing";

export {
  type StoredTableReservationDetails,
  storedTableReservationDetailsSchema,
} from "./table-reservation-product";

const _getStoredTableReservationDetails = (
  reservation: TableReservationDetails
): StoredTableReservationDetails =>
  getTableReservationProductIdentity(reservation);

import { normalizedTableReservationOrderSchema } from "./normalized-reservation-order";

export { normalizedTableReservationOrderSchema } from "./normalized-reservation-order";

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
