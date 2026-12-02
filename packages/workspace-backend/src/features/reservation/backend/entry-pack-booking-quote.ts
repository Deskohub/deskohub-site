import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { getCoworkCheckoutSummary } from "@deskohub/workspace-domain/features/checkout/checkout-summary-cowork";
import { buildCoworkReservationQuote } from "@deskohub/workspace-domain/features/checkout/reservation-quote-cowork";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { getCoworkAdvertisedPriceReservation } from "@deskohub/workspace-domain/features/reservation/cowork-reservation.i18n";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { CurrentCustomerAccount } from "../../account/backend/current-customer-account";
import {
  buildAdvertisedPriceState,
  sealAdvertisedPriceState,
} from "../../checkout/backend/checkout/advertised-price-state";
import { CoworkPassesReleaseGate } from "../../passes/backend/cowork-passes-release-gate";
import { EntryPackUnavailableError } from "../../passes/backend/entry-pack-redemption";
import type { SelectedReservation } from "./booking-selection";
import { resolveEntryPackBooking } from "./entry-pack-booking";

export const requireCoworkPassesRelease = CoworkPassesReleaseGate.isOpen.pipe(
  Effect.filterOrFail(
    (open) => open,
    () => new EntryPackUnavailableError({})
  ),
  Effect.asVoid
);

type EntryPackQuoteInput = {
  readonly reservation: SelectedReservation;
  readonly passId: OrderId;
  readonly locale: Locale;
};

const buildEntryPackAdvertisement = (
  input: EntryPackQuoteInput,
  forNewQuote?: true
) =>
  Effect.succeed(input).pipe(
    Effect.tap(() => requireCoworkPassesRelease),
    Effect.bind("holder", () =>
      CurrentCustomerAccount.pipe(
        Effect.flatMap((account) => account.requireActive)
      )
    ),
    Effect.bind("cowork", ({ reservation }) =>
      reservation.kind === "cowork"
        ? Effect.succeed(reservation)
        : Effect.fail(new EntryPackUnavailableError({}))
    ),
    Effect.bind("entryPack", ({ holder, cowork, passId }) =>
      WorkspaceDatabase.pipe(
        Effect.flatMap(({ db }) =>
          resolveEntryPackBooking({
            reservation: cowork,
            passId,
            holderAccountId: holder.accountId,
            db,
            ...(forNewQuote && { forNewQuote }),
          })
        )
      )
    ),
    Effect.bind("quote", ({ cowork, entryPack }) =>
      buildCoworkReservationQuote(cowork, { entryPack })
    ),
    Effect.bind("advertisedPriceToken", ({ cowork, quote, locale }) =>
      buildAdvertisedPriceState({
        kind: cowork.kind,
        reservation: getCoworkAdvertisedPriceReservation(cowork),
        locale,
        quote,
      }).pipe(Effect.flatMap((state) => sealAdvertisedPriceState(state)))
    ),
    Effect.map(({ cowork, quote, advertisedPriceToken }) => ({
      kind: cowork.kind,
      quote,
      summary: getCoworkCheckoutSummary(cowork, quote),
      advertisedPriceToken,
    }))
  );

/** Quote the holder's selected pack and sign its funding into the advertisement. */
export const buildEntryPackBookingQuote = Effect.fn(
  "buildEntryPackBookingQuote"
)((input: EntryPackQuoteInput) => buildEntryPackAdvertisement(input, true));

/** Checkout reuses a matching hold before testing eligibility for a new claim. */
export const buildEntryPackHoldAdvertisement = Effect.fn(
  "buildEntryPackHoldAdvertisement"
)((input: EntryPackQuoteInput) => buildEntryPackAdvertisement(input));
