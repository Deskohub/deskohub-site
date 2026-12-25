import { type DotyposReservation, DotyposService } from "@deskohub/dotypos";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { AdminPassDetail as AdminPassDetailView } from "@deskohub/workspace-rpc";
import { Effect, Option } from "effect";
import { getPassDayTableId } from "../backend/pass-desks";
import { readPassDayBookings } from "../backend/read-pass-day-bookings";
import { isEndedPassDay } from "../backend/settle-unlimited-pass-days";
import { type AdminPassDetail, readAdminPass } from "./pass-reads";
import { readPassWithdrawal } from "./pass-withdrawals";

type PassDetailView = typeof AdminPassDetailView.Type;
type DeskLabel = PassDetailView["deskLabels"][number];
type PassDayView = PassDetailView["days"][number];

const instantOrNull = (instant: Temporal.Instant | null) =>
  instant === null ? null : instant.toString();

/**
 * Each day with the table its live booking has, because staff move days in
 * Dotypos. A day Workspace has ended keeps its last stored table. A day has no
 * table when its booking left the date or Dotypos can't answer.
 */
const locatePassDays = Effect.fn("locatePassDays")(function* (
  days: AdminPassDetail["days"]
) {
  const bookings = yield* readPassDayBookings(
    days.flatMap((day) =>
      isEndedPassDay({ reservationState: day.status })
        ? []
        : (day.dotyposReservationId ?? [])
    )
  ).pipe(
    Effect.timeout("3 seconds"),
    Effect.orElseSucceed(() => new Map<string, DotyposReservation>())
  );
  return days.map(
    ({
      id,
      date,
      accessIssued,
      status,
      passDayTableId,
      dotyposReservationId,
      dotyposCustomerId,
    }): PassDayView => {
      const isEnded = isEndedPassDay({ reservationState: status });
      const tableId =
        isEnded || !date || !passDayTableId
          ? passDayTableId
          : getPassDayTableId(
              {
                serviceDate: date,
                passDayTableId,
                dotyposReservationId,
                dotyposCustomerId,
              },
              bookings
            );
      return { id, date, tableId: tableId ?? null, accessIssued, status };
    }
  );
});

/** The tables a pass's days sit at or moved between. */
const passTableIds = (
  days: readonly PassDayView[],
  moves: AdminPassDetail["moves"]
) =>
  new Set<DeskLabel["tableId"]>([
    ...days.flatMap((day) => (day.tableId ? [day.tableId] : [])),
    ...moves.flatMap((move) => [move.sourceTableId, move.targetTableId]),
  ]);

/** Desk names for the given tables; none when Dotypos can't list its tables. */
const passDeskLabels = Effect.fn("passDeskLabels")(function* (
  tableIds: ReadonlySet<DeskLabel["tableId"]>
) {
  if (tableIds.size === 0) return [];
  const dotypos = yield* DotyposService;
  const tables = yield* dotypos
    .getTables()
    .pipe(Effect.orElseSucceed(() => []));
  return tables.flatMap((table): DeskLabel[] => {
    const label = table.name?.trim();
    return label && tableIds.has(table.id)
      ? [{ tableId: table.id, label }]
      : [];
  });
});

/** A pass as administration shows it, with instants as ISO strings. */
export const toAdminPassDetailView = (
  detail: AdminPassDetail,
  days: readonly PassDayView[],
  deskLabels: readonly DeskLabel[]
): PassDetailView => ({
  ...detail,
  days,
  createdAt: detail.createdAt.toString(),
  paidAt: instantOrNull(detail.paidAt),
  attempts: detail.attempts.map((attempt) => ({
    ...attempt,
    refundedAt: instantOrNull(attempt.refundedAt),
    createdAt: attempt.createdAt.toString(),
  })),
  consent: detail.consent.map((item) => ({
    ...item,
    acceptedAt: item.acceptedAt.toString(),
  })),
  withdrawal: detail.withdrawal && {
    ...detail.withdrawal,
    submittedAt: detail.withdrawal.submittedAt.toString(),
    cancelledAt: instantOrNull(detail.withdrawal.cancelledAt),
  },
  moves: detail.moves.map((move) => ({
    ...move,
    requestedAt: move.requestedAt.toString(),
    attachedAt: instantOrNull(move.attachedAt),
    ambiguousAt: instantOrNull(move.ambiguousAt),
    settledAt: instantOrNull(move.settledAt),
  })),
  deskLabels,
});

/** A read pass as administration shows it, naming the desks it uses. */
export const describeAdminPass = Effect.fn("describeAdminPass")(function* (
  detail: AdminPassDetail
) {
  const days = yield* locatePassDays(detail.days);
  const deskLabels = yield* passDeskLabels(passTableIds(days, detail.moves));
  return toAdminPassDetailView(detail, days, deskLabels);
});

/** One pass as administration shows it, naming its desks; none when absent. */
export const readAdminPassView = Effect.fn("administration.readAdminPassView")(
  function* (passId: OrderId) {
    const detail = yield* readAdminPass(passId);
    if (!detail) return Option.none<PassDetailView>();
    const withdrawal = yield* readPassWithdrawal(passId);
    return Option.some<PassDetailView>({
      ...(yield* describeAdminPass(detail)),
      ...(Option.isSome(withdrawal) && {
        withdrawalProgress: withdrawal.value,
      }),
    });
  }
);
