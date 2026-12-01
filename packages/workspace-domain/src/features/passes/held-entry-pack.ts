import type { PlainDate } from "../../shared/utils/temporal";
import type { OrderId } from "../order/order";
import type { WorkspaceReservationId } from "../reservation/persistence-contracts";
import type { PassStatus } from "./pass";
import type { EntryPackSize, PassTier } from "./pass-offer";

export type HeldEntryPack = {
  readonly id: OrderId;
  readonly tier: PassTier;
  readonly entryCount: EntryPackSize;
  readonly entriesLeft: number;
  readonly paidAt: Temporal.Instant;
  readonly complimentary?: true;
  readonly canViewOrderStatus?: true;
  readonly validFrom: PlainDate;
  readonly validUntil: PlainDate;
  readonly status: PassStatus;
  readonly giftIssuedAt: Temporal.Instant | null;
  readonly giftClaimedAt: Temporal.Instant | null;
  readonly giftPaymentIsUsable: boolean;
  readonly claimedDates: readonly PlainDate[];
  /** Confirmed dates booked by this holder, excluding a previous holder's usage. */
  readonly bookedDates: readonly PlainDate[];
  /** Server-only lookup for editing a signed draft that already holds an entry. */
  readonly reservedEntryDates: Readonly<
    Partial<Record<WorkspaceReservationId, PlainDate>>
  >;
};
