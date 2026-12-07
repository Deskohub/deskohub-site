import { ReservationProductDetailsBackfill as Backfill } from "@deskohub/workspace-backend/features/reservation/backend/reservation-product-details-backfill.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";

export type { ReservationProductDetailsBackfillBatch } from "@deskohub/workspace-backend/features/reservation/backend/reservation-product-details-backfill.service";

/** The product-details backfill, wired to the workspace app's adapters. */
export class ReservationProductDetailsBackfill extends Backfill {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(WorkspaceDatabase.Default, WorkspaceDotyposLayer)
    )
  );
}
