import type { WorkspaceProductMonitorOption } from "../checkout/product-catalog";
import type { NormalizedCoworkReservationOrder } from "./normalized-reservation-order";

export type CoworkCheckoutAttemptDetails = {
  readonly kind: NormalizedCoworkReservationOrder["kind"];
  readonly date: NormalizedCoworkReservationOrder["date"];
  readonly entryTier: NormalizedCoworkReservationOrder["entryTier"];
  readonly coffee: boolean;
  readonly monitorOption: WorkspaceProductMonitorOption | null;
};

export const getCoworkCheckoutAttemptDetails = (
  reservation: NormalizedCoworkReservationOrder
): CoworkCheckoutAttemptDetails => ({
  kind: reservation.kind,
  date: reservation.date,
  entryTier: reservation.entryTier,
  coffee: reservation.coffee,
  monitorOption: reservation.monitorOption ?? null,
});
