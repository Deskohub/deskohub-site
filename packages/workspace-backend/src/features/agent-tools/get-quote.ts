import * as m from "@deskohub/i18n/paraglide/messages";
import { AgentToolError } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import {
  agentToolLocaleField,
  getAgentToolLocale,
} from "@deskohub/workspace-domain/features/agent-tools/agent-tool-locale";
import { toAgentToolMoney } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-money";
import type { GetQuoteResult } from "@deskohub/workspace-domain/features/agent-tools/get-quote.schema";
import type { AdvertisedPrice } from "@deskohub/workspace-domain/features/checkout/advertised-price";
import { getReservationQuoteDiscount } from "@deskohub/workspace-domain/features/checkout/reservation-quote-schema";
import { getFirstInvalidFieldPath } from "@deskohub/workspace-domain/shared/utils/schema-issue";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, Schema } from "effect";
import type { QuoteSelection } from "../reservation/backend/booking-selection";
import {
  getFundedReservationUrl,
  passFundingField,
  quoteWithEntryPack,
  requireAgentPassesOpen,
} from "./pass-funding";
import {
  completeSelectionFields,
  resolveFundableQuoteSelection,
  resolveQuoteSelection,
} from "./quote-selection";

export const ordinaryQuoteInputSchema = Schema.Struct({
  ...completeSelectionFields,
  locale: agentToolLocaleField,
});

export const quoteInputSchema = Schema.Struct({
  ...ordinaryQuoteInputSchema.fields,
  pass_id: passFundingField,
});

export type GetQuoteInput = typeof quoteInputSchema.Type;

const withInputSelection =
  <E, R>(
    resolve: (
      request: Parameters<typeof resolveQuoteSelection>[0]
    ) => Effect.Effect<QuoteSelection, E, R>
  ) =>
  (input: GetQuoteInput) =>
    Effect.succeed({ input }).pipe(
      Effect.let("locale", ({ input }) => getAgentToolLocale(input)),
      Effect.bind("now", () => currentInstant),
      Effect.bind("selection", resolve)
    );

/** The input's locale, the current instant, and its priceable selection. */
export const resolveQuoteInputSelection = withInputSelection(
  resolveQuoteSelection
);

const resolveFundableInputSelection = withInputSelection(
  resolveFundableQuoteSelection
);

export const toQuoteResult = ({
  input,
  locale,
  now,
  pricing: { advertised, reservationUrl },
}: {
  readonly input: GetQuoteInput;
  readonly locale: ReturnType<typeof getAgentToolLocale>;
  readonly now: Temporal.Instant;
  readonly pricing: {
    readonly advertised: AdvertisedPrice;
    readonly reservationUrl: string;
  };
}): GetQuoteResult => {
  const { expectedPrice, undiscountedPrice } = advertised.quote.payment;

  return {
    family: input.family,
    total: toAgentToolMoney(expectedPrice),
    regular_price: toAgentToolMoney(undiscountedPrice),
    discount: toAgentToolMoney(
      getReservationQuoteDiscount(advertised.quote.payment)
    ),
    ...(advertised.kind === "table" && {
      lines: [
        {
          type: "table-base",
          seats: advertised.quote.items[0].seats,
          amount: toAgentToolMoney(advertised.quote.items[0].amount),
        },
        {
          type: "table-usage",
          duration_minutes: advertised.quote.items[1].durationMinutes,
          amount: toAgentToolMoney(advertised.quote.items[1].amount),
        },
      ],
    }),
    quoted_at: now.toString(),
    note: m.agentToolQuoteNote({}, { locale }),
    reservation_url: reservationUrl,
  };
};

/** Prices a cowork selection funded by one of the signed-in holder's packs. */
export const priceFundedBooking = Effect.fn("agentTools.getFundedQuote")(
  (input: GetQuoteInput) => {
    const passId = input.pass_id;
    if (input.family !== "cowork" || passId === undefined) {
      return Effect.fail(AgentToolError.invalidInput("pass_id"));
    }
    return requireAgentPassesOpen.pipe(
      Effect.andThen(resolveFundableInputSelection(input)),
      Effect.bind("pricing", ({ selection, locale }) =>
        Effect.all({
          advertised: quoteWithEntryPack({ selection, locale, passId }),
          reservationUrl: getFundedReservationUrl(selection, passId),
        })
      )
    );
  }
);

/**
 * The funded quote the mounted WebMCP form prepares, with the proof its
 * Server Action needs.
 */
export const getBrowserPassPreparationQuote = (input: Schema.Json) =>
  Schema.decodeUnknownEffect(quoteInputSchema)(input).pipe(
    Effect.mapError(({ issue }) =>
      AgentToolError.invalidInput(getFirstInvalidFieldPath(issue))
    ),
    Effect.flatMap(priceFundedBooking),
    Effect.map((quote) => ({
      ...toQuoteResult(quote),
      advertised_price_token: quote.pricing.advertised.advertisedPriceToken,
    }))
  );
