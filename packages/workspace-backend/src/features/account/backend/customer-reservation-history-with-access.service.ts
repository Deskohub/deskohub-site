import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { isOpenOnCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import {
  currentInstant,
  temporalInstantToIsoString,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Context, Effect, Layer, Option } from "effect";
import type { IReservationAccessService } from "../../reservation/backend/reservation-access-reader";
import { ReservationRecords } from "../../reservation/backend/reservation-records";
import {
  type CustomerReservationHistoryService,
  type LiveReservationHistoryAccessLookup,
  type LiveReservationHistoryOrder,
  makeCustomerReservationHistory,
} from "./customer-reservation-history.service";

/**
 * The account history read live from Dotypos, whose confirmed bookings with
 * access today carry their door code: the customer API's reservation list.
 * Each code is resolved from the provider record the history just read, so
 * showing it costs no Dotypos read beyond the history's own. It always reads
 * records straight from Dotypos (`ReservationRecords.Provider`), never the
 * shared snapshots customers' AI agents read, which can predate a
 * cancellation. A code that can't be shown leaves its booking without one,
 * and never fails the history. A review account's sandbox shows none.
 */
export class CustomerReservationHistoryWithAccessService extends Context.Service<
  CustomerReservationHistoryWithAccessService,
  CustomerReservationHistoryService["Service"]
>()("@deskohub-workspace/account/CustomerReservationHistoryWithAccessService") {
  /** The history showing the codes the host's `access` reader resolves. */
  static fromAccess = <E, R>(
    access: Effect.Effect<IReservationAccessService, E, R>
  ) =>
    Layer.effect(
      this,
      Effect.flatMap(access, (reader) =>
        makeCustomerReservationHistory(lookupTodayAccess(reader))
      )
    ).pipe(Layer.provide(ReservationRecords.Provider));
}

/**
 * Resolves, side by side, the code of every confirmed order whose access
 * starts by today in Prague and hasn't ended.
 */
const lookupTodayAccess = (
  access: IReservationAccessService
): LiveReservationHistoryAccessLookup =>
  Effect.fn("CustomerReservationHistoryWithAccessService.lookupTodayAccess")(
    function* (orders: readonly LiveReservationHistoryOrder[], locale: Locale) {
      const now = yield* currentInstant;
      const resolved = yield* Effect.all(
        orders
          .filter((order) => hasAccessToday(order, now))
          .map((order) =>
            access
              .getAccessWithLiveRecord({
                orderId: order.orderId,
                locale,
                record: order.record,
              })
              .pipe(Effect.map((view) => [order.orderId, view] as const))
          ),
        { concurrency: "unbounded" }
      );
      return new Map(
        resolved.flatMap(([orderId, view]) =>
          view.state === "available"
            ? [
                [
                  orderId,
                  {
                    code: view.code,
                    accessStartsAt: temporalInstantToIsoString(
                      view.accessStartsAt
                    ),
                    accessEndsAt: temporalInstantToIsoString(view.accessEndsAt),
                  },
                ] as const,
              ]
            : []
        )
      );
    }
  );

/** Whether the order's door code works at some point of today in Prague. */
const hasAccessToday = (
  { status, accessInterval }: LiveReservationHistoryOrder,
  now: Temporal.Instant
) =>
  status === "confirmed" &&
  Option.exists(accessInterval, (interval) =>
    isOpenOnCurrentWorkspaceDate(interval, now)
  );
