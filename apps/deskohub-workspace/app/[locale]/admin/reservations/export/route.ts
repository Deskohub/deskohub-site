import { Effect } from "effect";
import { defineAdministrationListExportRoute } from "@/features/administration/list-export.server";
import { getAdministrationReservationExportColumns } from "@/features/administration/reservation-export";
import { reservationListQuery } from "@/features/administration/reservation-list-query";
import { exportAdministrationReservations } from "@/features/administration/reservation-reads-transport.server";
import {
  CoworkPassesReleaseGate,
  CoworkPassesReleaseGateForRun,
} from "@/features/passes/backend/cowork-passes-release-gate";

// The export reads Dotypos in sequence: the date range, then batches of
// bookings and customers. Each read can wait out the 30-second Dotypos request
// timeout and retry, which the default duration can't fit.
export const maxDuration = 300;

const exportReservations = defineAdministrationListExportRoute({
  columns: getAdministrationReservationExportColumns,
  // Like the installed list, without pass days: the website's release flag
  // doesn't speak for the paired API.
  installed: (client, params) =>
    client.exportAdministrationReservations(
      reservationListQuery.parseExport(params)
    ),
  name: "reservations",
  rows: Effect.fnUntraced(function* (params, locale) {
    const includePassDays = yield* CoworkPassesReleaseGate.isOpen.pipe(
      Effect.provide(CoworkPassesReleaseGateForRun)
    );
    return yield* exportAdministrationReservations(locale, {
      ...reservationListQuery.parseExport(params),
      ...(includePassDays && { includePassDays: true }),
    });
  }),
});

export { exportReservations as GET };
