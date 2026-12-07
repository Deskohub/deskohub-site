import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { AgentToolError } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import {
  coworkStayArgument,
  quoteSelectionFields,
} from "@deskohub/workspace-domain/features/agent-tools/reservation-selection";
import {
  workspaceCoworkCurrentTiers,
  workspaceProductMonitorOptions,
} from "@deskohub/workspace-domain/features/checkout/product-catalog";
import { Effect, Schema } from "effect";
import {
  type BookingSelectionInput,
  resolveBookingQuoteSelection,
  resolveCoworkQuoteSelection,
} from "../reservation/backend/booking-selection";

/** The arguments naming one complete, priceable selection. */
export const completeSelectionFields = {
  ...quoteSelectionFields,
  tier: Schema.optionalKey(
    Schema.Literals(workspaceCoworkCurrentTiers).annotate({
      description: "Cowork only, required: open-space or reserved-desk.",
    })
  ),
  coffee: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Cowork Open Space only: add coffee. Reserved Desk always includes it.",
    })
  ),
  monitor_option: Schema.optionalKey(
    Schema.Literals(workspaceProductMonitorOptions).annotate({
      description:
        "Cowork Reserved Desk only: add a monitor workstation in this configuration. Every configuration costs the same.",
    })
  ),
  stay: Schema.optionalKey(coworkStayArgument),
};

const completeSelectionSchema = Schema.Struct(completeSelectionFields);

type CompleteSelection = typeof completeSelectionSchema.Type;

type SelectionRequest = {
  readonly input: CompleteSelection;
  readonly locale: Locale;
  readonly now: Temporal.Instant;
};

const toQuoteSelectionRequest = ({ input, locale, now }: SelectionRequest) => ({
  selection: toBookingSelectionInput(input),
  locale,
  now,
});

/**
 * Resolves a tool's complete selection the way the booking pages accept it.
 * A failed office capacity lookup answers `quote_unavailable` in every tool.
 */
export const resolveQuoteSelection = (request: SelectionRequest) =>
  resolveBookingQuoteSelection(toQuoteSelectionRequest(request)).pipe(
    Effect.catchTag(
      "BookingSelectionRejected",
      (rejected) => Effect.fail(AgentToolError.rejectedSelection(rejected)),
      (lookupFailure) =>
        Effect.fail(
          AgentToolError.unavailable("quote_unavailable")(lookupFailure)
        )
    )
  );

/** Resolves a selection only an entry pack can fund: a cowork visit. */
export const resolveFundableQuoteSelection = (request: SelectionRequest) =>
  resolveCoworkQuoteSelection(toQuoteSelectionRequest(request)).pipe(
    Effect.catchTag(
      "BookingSelectionRejected",
      (rejected) => Effect.fail(AgentToolError.rejectedSelection(rejected)),
      (lookupFailure) =>
        Effect.fail(
          AgentToolError.unavailable("quote_unavailable")(lookupFailure)
        )
    )
  );

const toBookingSelectionInput = ({
  end_date,
  start_time,
  end_time,
  monitor_option,
  ...selection
}: CompleteSelection): BookingSelectionInput => ({
  ...selection,
  endDate: end_date,
  startTime: start_time,
  endTime: end_time,
  monitorOption: monitor_option,
});
