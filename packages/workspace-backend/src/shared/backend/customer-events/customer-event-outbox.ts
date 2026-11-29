import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { reservationCustomerEventKinds } from "@deskohub/workspace-domain/shared/backend/customer-events/customer-event";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect } from "effect";
import { WorkspaceTransaction } from "../../../db/database.service";
import { customerEvents } from "../../../db/schema/customer-events";

/**
 * A customer event as its writer records it: the kind, when it happened and
 * the ids it concerns. It never carries reservation state or profile values.
 */
export type NewCustomerEvent = (
  | {
      readonly kind: (typeof reservationCustomerEventKinds)[number];
      readonly occurredAt: Temporal.Instant;
      readonly dotyposCustomerId: DotyposCustomerId;
      readonly workspaceReservationId: WorkspaceReservationId;
    }
  | {
      readonly kind: "account-created";
      readonly occurredAt: Temporal.Instant;
      readonly dotyposCustomerId: DotyposCustomerId;
      readonly customerAccountId: CustomerAccountId;
    }
) & {
  /** When the writer recorded it; the database's clock when omitted. */
  readonly recordedAt?: Temporal.Instant;
};

/**
 * Records the event in the caller's transaction, so it commits or rolls back
 * with the write it describes. The `customer_events` unique indexes make a
 * retried write, or one the capture reconciler already recorded, a no-op.
 */
export const recordCustomerEvent = (
  event: NewCustomerEvent
): Effect.Effect<void, EffectDrizzleQueryError, WorkspaceTransaction> =>
  Effect.flatMap(WorkspaceTransaction, ({ db }) =>
    db
      .insert(customerEvents)
      .values(event)
      .onConflictDoNothing()
      .pipe(Effect.asVoid)
  );
