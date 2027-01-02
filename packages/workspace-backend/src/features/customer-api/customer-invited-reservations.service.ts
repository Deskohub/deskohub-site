import {
  type DotyposCustomerId,
  DotyposReservationIdSchema,
  DotyposService,
  getCustomerDisplayName,
} from "@deskohub/dotypos";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import {
  type CustomerInvitedReservation,
  type CustomerInvitedReservations,
  orderReservationLists,
} from "@deskohub/workspace-customer-api";
import { getReservationProductName } from "@deskohub/workspace-domain/features/account/reservation-product-name";
import { getWorkspaceTableProductTitle } from "@deskohub/workspace-domain/features/checkout/product-catalog.i18n";
import { isOpenOnCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Context, Effect, Layer, Option } from "effect";
import {
  WorkspaceDatabase,
  workspaceStatementConcurrency,
} from "../../db/database.service";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import {
  getLocalReservationStatus,
  getReservationStatus,
} from "../account/backend/customer-reservation-history.service";
import { decodeBookedReservation } from "../reservation/backend/booked-reservation";
import { getCustomerReservationPlacement } from "../reservation/backend/customer-reservation-placement";
import { ReservationAccessService } from "../reservation/backend/reservation-access.service";
import { ReservationRecords } from "../reservation/backend/reservation-records";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { getDotyposReservationAccessTiming } from "../reservation/backend/workspace-reservation.service";
import { ReservationInvitees } from "../reservation-invitees/backend/reservation-invitees.service";

const makeInvitedReservations = Effect.gen(function* () {
  const accounts = yield* CurrentCustomerAccount;
  const links = yield* CustomerAccountLinkRepository;
  const invitees = yield* ReservationInvitees;
  const reservations = yield* WorkspaceReservationRepository;
  const records = yield* ReservationRecords;
  const access = yield* ReservationAccessService;
  const dotypos = yield* DotyposService;

  const readBooker = (customerId: DotyposCustomerId) =>
    dotypos.getCustomer(customerId).pipe(
      Effect.map((found) =>
        Option.getOrNull(Option.flatMapNullishOr(found, getCustomerDisplayName))
      ),
      Effect.timeoutOrElse({
        duration: "8 seconds",
        orElse: () => Effect.succeed(null),
      }),
      Effect.orElseSucceed(() => null)
    );

  const load = Effect.fn("customerInvitedReservations.load")(function* (
    locale: Locale
  ) {
    const viewer = yield* accounts.requireActive;
    const dotyposCustomerId = yield* links.find(viewer.accountId);
    const orderIds = yield* invitees.findInvitedReservations({
      accountId: viewer.accountId,
      email: viewer.email,
      dotyposCustomerId,
    });
    const concurrency = yield* workspaceStatementConcurrency;
    const stored = yield* Effect.forEach(orderIds, reservations.findById, {
      concurrency,
    });
    const orders = stored.flatMap((row) =>
      (row?.reservationDetails.kind === "office" ||
        row?.reservationDetails.kind === "table") &&
      row.dotyposReservationId &&
      (row.paymentState === "paid" || row.reservationConfirmedAt !== null) &&
      row.authorAccountId !== viewer.accountId &&
      row.dotyposCustomerId !== dotyposCustomerId
        ? [
            {
              row,
              providerId: DotyposReservationIdSchema.make(
                row.dotyposReservationId
              ),
            },
          ]
        : []
    );
    const live = yield* records.listByIds(
      orders.map(({ providerId }) => providerId)
    );
    const withdrawn = yield* reservations.findWithdrawn(
      orders.map(({ row }) => row.id)
    );
    const liveById = new Map(live.map((record) => [record.id, record]));
    const loadTables = yield* Effect.cached(
      Effect.suspend(() => dotypos.getTables()).pipe(
        Effect.timeout("8 seconds"),
        Effect.option
      )
    );
    const now = yield* currentInstant;
    const officeProduct = { kind: "office" } as const;
    const officeName = getReservationProductName(officeProduct, locale);
    const bookers = yield* Effect.forEach(
      [...new Set(orders.map(({ row }) => row.dotyposCustomerId))],
      (id) => readBooker(id).pipe(Effect.map((name) => [id, name] as const)),
      { concurrency }
    );
    const bookerNames = new Map(bookers);
    const entries = yield* Effect.forEach(
      orders,
      Effect.fnUntraced(function* ({
        row,
        providerId,
      }: (typeof orders)[number]) {
        const record = liveById.get(providerId);
        const facts = { ...row, withdrawn: withdrawn.has(row.id) };
        const status = record
          ? getReservationStatus(record, facts)
          : (getLocalReservationStatus(facts) ?? "requires-attention");
        const timing = record
          ? yield* getDotyposReservationAccessTiming({
              reservationId: row.id,
              reservation: decodeBookedReservation(
                record,
                row.reservationDetails
              ),
            }).pipe(Effect.option)
          : Option.none();
        const window = Option.getOrNull(timing);
        const today =
          record &&
          status === "confirmed" &&
          window &&
          isOpenOnCurrentWorkspaceDate(
            {
              startsAt: window.reservedFrom,
              endsAt: window.reservedUntil,
            },
            now
          )
            ? yield* access.getAccessWithLiveRecord({
                orderId: row.id,
                locale,
                record,
              })
            : undefined;

        const details = row.reservationDetails;
        const isTeamTable = details.kind === "table";
        const product = isTeamTable
          ? {
              kind: "other" as const,
              family: "table" as const,
              ...(details.seats !== undefined &&
                details.durationMinutes !== undefined && {
                  teamTable: {
                    kind: "table" as const,
                    seats: details.seats,
                    durationMinutes: details.durationMinutes,
                  },
                }),
            }
          : officeProduct;
        const tableName =
          isTeamTable &&
          today?.state === "available" &&
          record?.status === "CONFIRMED" &&
          record._tableId
            ? Option.getOrUndefined(
                Option.map(
                  yield* loadTables,
                  (tables) =>
                    getCustomerReservationPlacement({
                      reservationDetails: details,
                      dotyposReservation: record,
                      tables,
                      seatingMap: false,
                    }).table?.name
                )
              )
            : undefined;
        return {
          entry: {
            orderId: row.id,
            product,
            productName: isTeamTable
              ? getWorkspaceTableProductTitle(locale)
              : officeName,
            status,
            accessStartsAt: window?.reservedFrom.toString() ?? null,
            accessEndsAt: window?.reservedUntil.toString() ?? null,
            bookedBy: {
              name: bookerNames.get(row.dotyposCustomerId) ?? null,
            },
            ...(today?.state === "available" && {
              todayAccess: {
                code: today.code,
                accessStartsAt: today.accessStartsAt.toString(),
                accessEndsAt: today.accessEndsAt.toString(),
                ...(tableName && { tableName }),
              },
            }),
          } satisfies CustomerInvitedReservation,
          ended:
            status === "cancelled" ||
            (window !== null &&
              Temporal.Instant.compare(window.reservedUntil, now) <= 0),
        };
      }),
      { concurrency }
    );
    const { current, past } = orderReservationLists(
      {
        current: entries.filter(({ ended }) => !ended),
        past: entries.filter(({ ended }) => ended),
      },
      ({ entry }) => ({
        id: entry.orderId,
        startsAt: entry.accessStartsAt,
        endsAt: entry.accessEndsAt,
      })
    );
    return {
      current: current.map(({ entry }) => entry),
      past: past.map(({ entry }) => entry),
    } satisfies CustomerInvitedReservations;
  });

  return { load };
});

export class CustomerInvitedReservationsService extends Context.Service<
  CustomerInvitedReservationsService,
  Effect.Success<typeof makeInvitedReservations>
>()("@deskohub-workspace/customer-api/CustomerInvitedReservationsService") {
  static Default = Layer.effect(
    CustomerInvitedReservationsService,
    makeInvitedReservations
  );

  static withAccess = <E, AccountError>(
    access: Layer.Layer<ReservationAccessService, E>,
    account: Layer.Layer<CurrentCustomerAccount, AccountError>
  ) => {
    return CustomerInvitedReservationsService.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          access,
          account,
          CustomerAccountLinkRepository.Default,
          ReservationInvitees.Live,
          ReservationRecords.Provider,
          WorkspaceReservationRepository.Default.pipe(
            Layer.provide(WorkspaceDatabase.Default)
          )
        )
      )
    );
  };
}
