import { DotyposService } from "@deskohub/dotypos";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { AdminPassDetail as AdminPassDetailView } from "@deskohub/workspace-rpc";
import { Effect, Option } from "effect";
import { type AdminPassDetail, readAdminPass } from "./pass-reads";
import { readPassWithdrawal } from "./pass-withdrawals";

type PassDetailView = typeof AdminPassDetailView.Type;
type DeskLabel = PassDetailView["deskLabels"][number];

const instantOrNull = (instant: Temporal.Instant | null) =>
  instant === null ? null : instant.toString();

/** The tables a pass's days sit at or moved between. */
const passTableIds = (detail: AdminPassDetail) =>
  new Set<DeskLabel["tableId"]>([
    ...detail.days.flatMap((day) => (day.tableId ? [day.tableId] : [])),
    ...detail.moves.flatMap((move) => [move.sourceTableId, move.targetTableId]),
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
  deskLabels: readonly DeskLabel[]
): PassDetailView => ({
  ...detail,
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
export const describeAdminPass = (detail: AdminPassDetail) =>
  Effect.map(passDeskLabels(passTableIds(detail)), (deskLabels) =>
    toAdminPassDetailView(detail, deskLabels)
  );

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
