import {
  ReservationRecords as Records,
  type ReservationRecordReads,
} from "@deskohub/workspace-backend/features/reservation/backend/reservation-records";
import { Layer } from "effect";
import { BackendService } from "@/shared/backend/backend-service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";

export {
  type ReservationRecordReads,
  type ReservationRecordsError,
  readReservationSnapshotGroups,
} from "@deskohub/workspace-backend/features/reservation/backend/reservation-records";

/** The backend's reservation records, read live through Vercel's Dotypos. */
export class ReservationRecords extends BackendService<
  Records,
  ReservationRecordReads
>()("@deskohub-workspace/reservation/ReservationRecords") {
  static Provider = Records.Provider;

  static Live = this.Provider.pipe(Layer.provide(WorkspaceDotyposLayer));
}
