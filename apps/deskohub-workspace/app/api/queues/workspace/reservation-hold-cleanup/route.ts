import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  ReservationHoldCleanupService,
  reservationHoldCleanupConsumer,
  reservationHoldCleanupTopic,
} from "@/features/checkout/backend/holds";
import { defineQueueRoute } from "@/shared/backend/queue/queue-route";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";

const ReservationHoldCleanupScheduleConsumerLive = Layer.mergeAll(
  ReservationHoldCleanupService.Live,
  WorkspaceReservationRepository.Default.pipe(
    Layer.provide(WorkspaceDatabase.Default)
  )
).pipe(Layer.provide(VercelQueuePublisher));

export const POST = defineQueueRoute(
  "reservationHoldCleanupSchedule",
  reservationHoldCleanupTopic.topic,
  reservationHoldCleanupConsumer(ReservationHoldCleanupScheduleConsumerLive)
);
