import type {
  DotyposCustomerId,
  DotyposReservationId,
  DotyposTableId,
} from "@deskohub/dotypos";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { PassTier } from "@deskohub/workspace-domain/features/passes/pass-offer";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";

export type PendingPassDayCapacity = {
  readonly passId: OrderId;
  readonly serviceDate: PlainDate;
  readonly tableId: DotyposTableId;
  readonly customerId: DotyposCustomerId;
  readonly tier: PassTier;
  readonly holdRequestedAt: Temporal.Instant | null;
  readonly holdAmbiguous: boolean;
  readonly holdGeneration: string | null;
  readonly providerReservationId: DotyposReservationId | null;
  readonly movableReservationId?: WorkspaceReservationId;
  readonly moveClaim?: true;
};
