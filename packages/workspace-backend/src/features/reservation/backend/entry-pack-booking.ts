import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { NormalizedCoworkReservationOrder } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, Schema } from "effect";
import type { WorkspaceDatabase } from "../../../db/database.service";
import {
  EntryPackUnavailableError,
  loadEntryPackRedemption,
} from "../../passes/backend/entry-pack-redemption";

/** Resolve the holder's pack for the selected tier, including the workstation. */
export const resolveEntryPackBooking = Effect.fn("resolveEntryPackBooking")(
  function* (input: {
    readonly reservation: Pick<
      NormalizedCoworkReservationOrder,
      "entryTier" | "monitorOption"
    > & { readonly date: string };
    readonly passId: OrderId;
    readonly holderAccountId: CustomerAccountId;
    readonly db: WorkspaceDatabase["Service"]["db"];
    readonly forNewQuote?: true;
  }) {
    const { reservation, passId, holderAccountId, db, forNewQuote } = input;
    const date = yield* Schema.decodeEffect(plainDateStringSchema)(
      reservation.date
    ).pipe(Effect.mapError(() => new EntryPackUnavailableError({})));
    const entryPack = yield* loadEntryPackRedemption(
      db,
      { passId, holderAccountId, date },
      forNewQuote
    );
    const coveredTier =
      entryPack.tier === "reserved-desk-workstation"
        ? reservation.entryTier === "reserved-desk" &&
          Boolean(reservation.monitorOption)
        : entryPack.tier === reservation.entryTier;
    if (!coveredTier) return yield* new EntryPackUnavailableError({});

    return entryPack;
  }
);
