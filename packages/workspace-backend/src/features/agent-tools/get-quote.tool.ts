import { AgentToolError } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import { getQuoteResultSchema } from "@deskohub/workspace-domain/features/agent-tools/get-quote.schema";
import { discoveryTools } from "@deskohub/workspace-ports";
import { Effect, Match } from "effect";
import { buildAdvertisedPrice } from "../checkout/backend/checkout/advertised-price";
import type { QuoteSelection } from "../reservation/backend/booking-selection";
import { getShareableReservationUrl } from "../reservation/backend/shareable-reservation-url";
import { WorkspaceAvailabilityService } from "../reservation/backend/workspace-availability.service";
import { defineAgentTool, defineMixedAccessAgentTool } from "./agent-tool";
import {
  type GetQuoteInput,
  ordinaryQuoteInputSchema,
  priceFundedBooking,
  quoteInputSchema,
  resolveQuoteInputSelection,
  toQuoteResult,
} from "./get-quote";
import { passFundingScope, withoutPassFunding } from "./pass-funding";

const quoteToolDefinition = {
  name: discoveryTools.quote,
  title: "Quote a Deskohub Workspace booking",
  description:
    "Prices a complete selection anonymously. A Team Table is priced per person: pass the number of people as seats, not a table size, with the exact start and end times. The quote fails with invalid_input for seats when the group is larger than every table, and with selection_unavailable when no table that fits is free at that time. The total includes any public sale, and the reservation link opens the booking page with the selection filled in. Use check_availability to find free dates and times.",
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
