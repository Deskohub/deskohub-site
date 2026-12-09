import "server-only";

import { readOfficeReservationSeatCapacity } from "@deskohub/workspace-backend/features/office/backend/office-reservation-capacity";
import { Effect, Option } from "effect";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { remoteReservationReads } from "@/shared/rpc/reservation-reads-backend";
import { ReservationReadsBackendLive } from "@/shared/rpc/reservation-reads-transport.server";

/** Reads the office seat capacity through Workspace API, or from Dotypos here. */
export const loadOfficeReservationSeatCapacity = Effect.fn(
  function* () {
    const remote = yield* remoteReservationReads;
    if (Option.isSome(remote)) return yield* remote.value.officeSeatCapacity;
    return yield* readOfficeReservationSeatCapacity().pipe(
      Effect.provide(WorkspaceDotyposLayer)
    );
  },
  (effect) =>
    effect.pipe(
      Effect.provide(ReservationReadsBackendLive),
      runWorkspaceEffect("reservation.office.load-seat-capacity", {
        boundary: "page",
      })
    )
);
