import { Option } from "effect";
import { parseInstant } from "../../shared/utils/temporal";
import type { WorkspaceCoworkProductTier } from "../checkout/product-catalog";
import {
  type CoworkStay,
  getBookedCoworkStay,
} from "../reservation/cowork-stay";

/** The product of an account history entry, as far as its stay depends on it. */
type ReservationSummaryProduct =
  | { readonly kind: "cowork"; readonly tier: WorkspaceCoworkProductTier }
  | { readonly kind: "meeting-room" | "office" | "table" | "other" };

/**
 * A cowork history entry's stay, read from its booked time, since nothing
 * stores it. `undefined` for another product, or while its time can't be read.
 */
export const getReservationSummaryStay = ({
  product,
  startsAt,
  endsAt,
}: {
  readonly product: ReservationSummaryProduct;
  readonly startsAt: string | null;
  readonly endsAt: string | null;
}): CoworkStay | undefined =>
  product.kind === "cowork"
    ? Option.all({
        startsAt: Option.flatMap(Option.fromNullishOr(startsAt), parseInstant),
        endsAt: Option.flatMap(Option.fromNullishOr(endsAt), parseInstant),
      }).pipe(
        Option.map((interval) =>
          getBookedCoworkStay({ tier: product.tier, interval })
        ),
        Option.getOrUndefined
      )
    : undefined;
