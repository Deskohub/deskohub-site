import "server-only";

import type { DotyposReservationId } from "@deskohub/dotypos";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import type { ReservationListInput } from "@deskohub/workspace-backend/features/administration/administration-reservation-reads";
import { Effect } from "effect";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
import {
  type AdministrationBookingListInput,
  type AdministrationOverviewSource,
  type AdministrationReservationExportInput,
  AdministrationService,
  getAdministrationReservationOverview,
} from "./administration.service";
import { orderFromWire } from "./payment-administration-transport.server";

const locally = <A, E>(
  read: (
    administration: AdministrationService["Service"]
  ) => Effect.Effect<A, E>
) =>
  Effect.flatMap(AdministrationService, read).pipe(
    Effect.provide(AdministrationService.Live)
  );

/** Remote read for the Overview: reservation counts and the last week's customers. */
export const readAdministrationOverviewRemote = (client: WorkspaceRpcClient) =>
  client.getAdministrationOverview();

/**
 * The Overview: reservation counts and the last week's customers. Locally it
 * counts over `source`, which a request shares with the reservation overview.
 */
export const readAdministrationOverview = <E>(
  locale: SupportedLocale,
  source: Effect.Effect<AdministrationOverviewSource, E>
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(source, (loaded) =>
      locally((administration) => administration.loadOverview(loaded))
    ),
    readAdministrationOverviewRemote
  );

/** Remote read for the Overview's reservation counts alone. */
export const readAdministrationReservationOverviewRemote = (
  client: WorkspaceRpcClient
) => client.getAdministrationReservationOverview();

/** The Overview's reservation counts alone, locally over the request's `source`. */
export const readAdministrationReservationOverview = <E>(
  locale: SupportedLocale,
  source: Effect.Effect<AdministrationOverviewSource, E>
) =>
  withAdministrationTransport(
    locale,
    Effect.map(source, getAdministrationReservationOverview),
    readAdministrationReservationOverviewRemote
  );

/** Remote read for how many reservations the two work queues staff act on hold. */
export const countAdministrationReservationsNeedingStaffRemote = (
  client: WorkspaceRpcClient
) =>
  Effect.all(
    {
      attention: client.countAdministrationReservationsNeedingAttention(),
      refunds: client.countAdministrationReservationsNeedingRefund(),
    },
    { concurrency: "unbounded" }
  );

/** How many reservations the two work queues staff act on hold. */
export const countAdministrationReservationsNeedingStaff = (
  locale: SupportedLocale
) =>
  withAdministrationTransport(
    locale,
    locally((administration) =>
      Effect.all(
        {
          attention: administration.countReservationsNeedingAttention(),
          refunds: administration.countReservationsNeedingRefund(),
        },
        { concurrency: "unbounded" }
      )
    ),
    countAdministrationReservationsNeedingStaffRemote
  );

/** Remote read for reservations per day over the activity range. */
export const readAdministrationReservationActivityRemote = (
  client: WorkspaceRpcClient
) => client.getAdministrationReservationActivity();

/** Reservations per day over the activity range. */
export const readAdministrationReservationActivity = (
  locale: SupportedLocale
) =>
  withAdministrationTransport(
    locale,
    locally((administration) => administration.loadReservationActivity()),
    readAdministrationReservationActivityRemote
  );

/** Remote read for one page of the reservation list. */
export const listAdministrationReservationsRemote =
  (input: ReservationListInput) => (client: WorkspaceRpcClient) =>
    client.listAdministrationReservations(input);

/** One page of the reservation list. */
export const listAdministrationReservations = (
  locale: SupportedLocale,
  input: ReservationListInput
) =>
  withAdministrationTransport(
    locale,
    locally((administration) => administration.listReservations(input)),
    listAdministrationReservationsRemote(input)
  );

/** Every reservation the list's filters match, for the CSV export. */
export const exportAdministrationReservations = (
  locale: SupportedLocale,
  input: AdministrationReservationExportInput
) =>
  withAdministrationTransport(
    locale,
    locally((administration) => administration.exportReservations(input)),
    (client) => client.exportAdministrationReservations(input)
  );

/** One reservation with everything its page shows; null when absent. */
export const loadAdministrationReservationDetail = (
  locale: SupportedLocale,
  reservationId: WorkspaceReservationId
) =>
  withAdministrationTransport(
    locale,
    locally((administration) => administration.loadReservation(reservationId)),
    (client) =>
      client.getAdministrationReservation({ reservationId }).pipe(
        Effect.map(
          (detail) =>
            detail && {
              ...detail,
              dotyposCancellation: detail.dotyposCancellation ?? null,
              restorationOwed: detail.restorationOwed ?? null,
              unsettledPayments: detail.unsettledPayments ?? [],
              orders: detail.orders.map(orderFromWire),
            }
        )
      )
  );

/** The product a reservation's breadcrumb names; null when absent. */
export const loadAdministrationReservationProduct = (
  locale: SupportedLocale,
  reservationId: WorkspaceReservationId
) =>
  withAdministrationTransport(
    locale,
    locally((administration) =>
      administration.loadReservationProduct(reservationId)
    ),
    (client) => client.getAdministrationReservationProduct({ reservationId })
  );

/** The reservation an administrator's identifier names; null when none. */
export const findAdministrationReservationId = (
  locale: SupportedLocale,
  identifier: string
) =>
  withAdministrationTransport(
    locale,
    locally((administration) => administration.findReservationId(identifier)),
    (client) => client.findAdministrationReservationId({ identifier })
  );

/** One page of a day's Dotypos bookings. */
export const listAdministrationBookings = (
  locale: SupportedLocale,
  input: AdministrationBookingListInput
) =>
  withAdministrationTransport(
    locale,
    locally((administration) => administration.listBookings(input)),
    (client) => client.listAdministrationBookings(input)
  );

/** One Dotypos booking; null when absent. */
export const loadAdministrationBookingDetail = (
  locale: SupportedLocale,
  bookingId: DotyposReservationId
) =>
  withAdministrationTransport(
    locale,
    locally((administration) => administration.loadBooking(bookingId)),
    (client) => client.getAdministrationBooking({ bookingId })
  );

/** What a booking's breadcrumb names it by; null when absent. */
export const loadAdministrationBookingBreadcrumb = (
  locale: SupportedLocale,
  bookingId: DotyposReservationId
) =>
  withAdministrationTransport(
    locale,
    locally((administration) =>
      administration.loadBookingBreadcrumb(bookingId)
    ),
    (client) => client.getAdministrationBookingBreadcrumb({ bookingId })
  );
