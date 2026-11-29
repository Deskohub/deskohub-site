import { Effect } from "effect";
import { AdvertisedPriceMismatchError } from "./advertised-price-mismatch";
import type { AdvertisedPriceState } from "./advertised-price-state";

/** An opened advertisement snapshot of one reservation family. */
export type FamilyAdvertisedPriceState<
  Kind extends AdvertisedPriceState["kind"],
> = Extract<AdvertisedPriceState, { readonly kind: Kind }>;

/**
 * The snapshot when it advertised the `kind` family. A snapshot of another
 * family doesn't match the submitted reservation.
 */
export const requireAdvertisedPriceStateKind =
  <Kind extends AdvertisedPriceState["kind"]>(kind: Kind) =>
  (state: AdvertisedPriceState) =>
    Effect.succeed(state).pipe(
      Effect.filterOrFail(
        (candidate): candidate is FamilyAdvertisedPriceState<Kind> =>
          candidate.kind === kind,
        AdvertisedPriceMismatchError.inputMismatch
      )
    );
