import type { ReservationHoldCleanupSchedule } from "@deskohub/workspace-domain/features/checkout/reservation-hold-cleanup-schedule";
import { Context, Data, type Effect } from "effect";

export class ReservationHoldCleanupScheduleError extends Data.TaggedError(
  "ReservationHoldCleanupScheduleError"
)<{
  readonly message: string;
  readonly cause?: unknown;
}> {
  static fromError(message: string) {
    return (cause: unknown) =>
      new ReservationHoldCleanupScheduleError({ message, cause });
  }
}

interface IReservationHoldCleanupScheduleService {
  readonly enqueueCleanup: (
    input: ReservationHoldCleanupSchedule
  ) => Effect.Effect<void, ReservationHoldCleanupScheduleError>;
}

export class ReservationHoldCleanupScheduleService extends Context.Service<
  ReservationHoldCleanupScheduleService,
  IReservationHoldCleanupScheduleService
>()("ReservationHoldCleanupScheduleService") {}
