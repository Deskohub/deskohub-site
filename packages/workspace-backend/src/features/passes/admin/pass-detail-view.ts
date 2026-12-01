import { DotyposService } from "@deskohub/dotypos";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { AdminPassDetail as AdminPassDetailView } from "@deskohub/workspace-rpc";
import { Effect, Option } from "effect";
import { type AdminPassDetail, readAdminPass } from "./pass-reads";

type PassDetailView = typeof AdminPassDetailView.Type;
type DeskLabel = PassDetailView["deskLabels"][number];

const instantOrNull = (instant: Temporal.Instant | null) =>
  instant === null ? null : instant.toString();

/** Desk names for the pass's tables; none when Dotypos can't list its tables. */
const passDeskLabels = Effect.gen(function* () {
  const dotypos = yield* DotyposService;
  const tables = yield* dotypos
    .getTables()
    .pipe(Effect.orElseSucceed(() => []));
  return tables.flatMap((table): DeskLabel[] => {
    const label = table.name?.trim();
    return label ? [{ tableId: table.id, label }] : [];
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

/** One pass as administration shows it, naming its desks; none when absent. */
export const readAdminPassView = Effect.fn("administration.readAdminPassView")(
  function* (passId: OrderId) {
    const detail = yield* readAdminPass(passId);
    if (!detail) return Option.none<PassDetailView>();
    const deskLabels = detail.days.length > 0 ? yield* passDeskLabels : [];
    return Option.some(toAdminPassDetailView(detail, deskLabels));
  }
);
