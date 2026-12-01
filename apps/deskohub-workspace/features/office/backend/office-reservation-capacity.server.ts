import "server-only";

import { DotyposService } from "@deskohub/dotypos";
import { getOfficeReservationSeatCapacity } from "@deskohub/workspace-backend/features/office/backend/office-reservation-capacity";
import { Effect } from "effect";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";

export const loadOfficeReservationSeatCapacity = Effect.fn(
  function* () {
    const dotypos = yield* DotyposService;
    return yield* getOfficeReservationSeatCapacity(yield* dotypos.getTables());
  },
  (effect) =>
    effect.pipe(
      Effect.provide(WorkspaceDotyposLayer),
      runWorkspaceEffect("reservation.office.load-seat-capacity", {
        boundary: "page",
      })
    )
);
