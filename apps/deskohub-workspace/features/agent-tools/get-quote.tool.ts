import {
  type GetQuoteInput,
  ordinaryQuoteInputSchema,
  priceFundedBooking,
  quoteInputSchema,
  resolveQuoteInputSelection,
  toQuoteResult,
} from "@deskohub/workspace-backend/features/agent-tools/get-quote";
import { AgentToolError } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import { Effect, Match } from "effect";
import { buildAdvertisedPrice } from "@/features/checkout/backend/checkout/advertised-price.server";
import type { QuoteSelection } from "@/features/reservation/backend/booking-selection";
import { getShareableReservationUrl } from "@/features/reservation/backend/shareable-reservation-url";
import { WorkspaceAvailabilityService } from "@/features/reservation/backend/workspace-availability.service";
import { defineAgentTool, defineMixedAccessAgentTool } from "./agent-tool";
import { getQuoteResultSchema } from "./get-quote.schema";
import { passFundingScope, withoutPassFunding } from "./pass-funding";

export { getBrowserPassPreparationQuote } from "@deskohub/workspace-backend/features/agent-tools/get-quote";

const quoteToolDefinition = {
  name: "get_quote",
  title: "Quote a Deskohub Workspace booking",
  description:
    "Prices a complete selection anonymously. A Team Table quote checks the date, offered seat count, and exact start and end times before pricing. The total includes any public sale, and the reservation link opens the booking page with the selection filled in. Use check_availability to find free dates and times.",
  readOnly: true,
  unavailableCode: "quote_unavailable",
  input: quoteInputSchema,
  output: getQuoteResultSchema,
} as const;

const priceQuoteSelection = ({
  selection,
}: {
  readonly selection: QuoteSelection;
}) =>
  Effect.all(
    {
      advertised: buildAdvertisedPrice(selection.request),
      reservationUrl: getShareableReservationUrl(
        selection.reservationSelection
      ),
    },
    { concurrency: "unbounded" }
  ).pipe(Effect.mapError(AgentToolError.unavailable("quote_unavailable")));

const quoteOrdinaryBooking = Effect.fn("agentTools.getQuote")(
  (input: GetQuoteInput) =>
    resolveQuoteInputSelection(input).pipe(
      Effect.tap(({ selection: { reservation } }) =>
        reservation.kind === "table"
          ? WorkspaceAvailabilityService.pipe(
              Effect.flatMap((service) => service.ensureAvailable(reservation)),
              Effect.mapError((cause) =>
                Match.value(cause).pipe(
                  Match.tag(
                    "WorkspaceTableUnavailableError",
                    AgentToolError.refused("selection_unavailable")
                  ),
                  Match.tag(
                    "TeamTableAvailabilityClosed",
                    AgentToolError.unsupportedFamily
                  ),
                  Match.orElse(AgentToolError.unavailable("quote_unavailable"))
                )
              )
            )
          : Effect.void
      ),
      Effect.bind("pricing", priceQuoteSelection),
      Effect.map(toQuoteResult)
    )
);

export const getQuoteTool = defineMixedAccessAgentTool({
  ...quoteToolDefinition,
  scopeWhenArgument: passFundingScope,
  run: quoteOrdinaryBooking,
  runWithGrant: (input) =>
    priceFundedBooking(input).pipe(Effect.map(toQuoteResult)),
});

export const getOrdinaryQuoteTool = withoutPassFunding(
  getQuoteTool,
  ordinaryQuoteInputSchema
);

export const getBrowserPassQuoteTool = defineAgentTool({
  ...quoteToolDefinition,
  access: "public",
  run: (input: GetQuoteInput) =>
    priceFundedBooking(input).pipe(Effect.map(toQuoteResult)),
});
