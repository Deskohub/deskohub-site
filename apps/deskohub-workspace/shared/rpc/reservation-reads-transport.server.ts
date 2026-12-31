import "server-only";

import { DotyposTableSchema } from "@deskohub/dotypos";
import { baseLocale } from "@deskohub/i18n/locale-registry";
import {
  CalendarDefinitionsSchema,
  CalendarSalesSchema,
  CalendarSalesSourceSchema,
} from "@deskohub/workspace-backend/features/discounts/calendar-discount-source";
import { ReservationRecordSchema } from "@deskohub/workspace-backend/features/reservation/backend/reservation-record";
import { Effect, Layer, Option, Schema } from "effect";
import { orWhenUnsupported } from "./backend-compatibility.server";
import {
  type RemoteReservationReads,
  ReservationReadsBackend,
} from "./reservation-reads-backend";
import {
  reservationReadsBackend,
  type WorkspacePreviewBinding,
} from "./workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "./workspace-rpc-client.server";

const remoteReservationReads = (
  preview: WorkspacePreviewBinding | undefined
): RemoteReservationReads => {
  const caller = RequestCaller.public(baseLocale);
  return {
    tables: withWorkspaceRpcClient(caller, preview, (client) =>
      client.reservationTables()
    ).pipe(
      Effect.flatMap(Schema.decodeEffect(Schema.Array(DotyposTableSchema)))
    ),
    activeReservations: (interval) =>
      withWorkspaceRpcClient(caller, preview, (client) =>
        client.activeReservations(interval)
      ).pipe(
        Effect.flatMap(
          Schema.decodeEffect(Schema.Array(ReservationRecordSchema))
        )
      ),
    calendarLimitations: (query) =>
      withWorkspaceRpcClient(caller, preview, (client) =>
        client.calendarLimitations(query)
      ),
    calendarSales: (bookingDate) =>
      withWorkspaceRpcClient(caller, preview, (client) =>
        client.calendarSales({ bookingDate })
      ).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(CalendarSalesSchema)),
        orWhenUnsupported(null)
      ),
    calendarDefinitions: (ids) =>
      withWorkspaceRpcClient(caller, preview, (client) =>
        client.calendarDefinitions({ ids })
      ).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(CalendarDefinitionsSchema)),
        orWhenUnsupported(null)
      ),
    calendarDiscounts: (bookingDate) =>
      withWorkspaceRpcClient(caller, preview, (client) =>
        client.calendarDiscounts({ bookingDate })
      ).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(CalendarSalesSourceSchema))
      ),
    officeSeatCapacity: withWorkspaceRpcClient(
      caller,
      preview,
      (client) => client.officeSeatCapacity(),
      "availability"
    ),
    faqOccupancy: withWorkspaceRpcClient(caller, preview, (client) =>
      client.faqOccupancy()
    ),
  };
};

/** Binds public reservation reads to this deployment's transport settings. */
export const ReservationReadsBackendLive = Layer.succeed(
  ReservationReadsBackend,
  {
    remote: Effect.map(reservationReadsBackend, ({ transport, preview }) =>
      transport === "local"
        ? Option.none()
        : Option.some(remoteReservationReads(preview))
    ),
  }
);
