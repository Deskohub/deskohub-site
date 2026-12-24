import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { customerPassesAgentScope } from "@deskohub/workspace-domain/features/account/agent-scopes";
import { AgentToolError } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import {
  type OrderId,
  orderIdSchema,
} from "@deskohub/workspace-domain/features/order/order";
import { toClosedStandardJSONSchemaV1 } from "@deskohub/workspace-domain/shared/utils/closed-json-schema";
import { Effect, Predicate, Schema } from "effect";
import { CoworkPassesReleaseGate } from "../passes/backend/cowork-passes-release-gate";
import type { QuoteSelection } from "../reservation/backend/booking-selection";
import { buildEntryPackBookingQuote } from "../reservation/backend/entry-pack-booking-quote";
import { getShareableReservationUrl } from "../reservation/backend/shareable-reservation-url";
import { type AgentTool, hasAgentToolArgument } from "./agent-tool";

export const passFundingScope = {
  argument: "pass_id",
  scope: customerPassesAgentScope,
} as const;

/** Publish the ordinary input while the rollout is closed, and reject a stale funded call. */
export const withoutPassFunding = <R>(
  { scopeWhenArgument: _scope, call, ...tool }: AgentTool<R>,
  input?: Schema.Constraint
): AgentTool<R> => ({
  ...tool,
  input: input ? toClosedStandardJSONSchemaV1(input) : tool.input,
  call: (args, caller) =>
    hasAgentToolArgument(args, passFundingScope.argument)
      ? Effect.fail(AgentToolError.serviceUnavailable())
      : call(args, caller),
});

export const passFundingField = Schema.optionalKey(
  orderIdSchema.annotate({
    description:
      "Cowork only: the ID of the customer's entry pack from list_passes. Requires the customer's permission to use passes. Leave it out for an ordinary quote or booking.",
  })
);

export const requireAgentPassesOpen = CoworkPassesReleaseGate.isOpen.pipe(
  Effect.filterOrFail(Boolean, AgentToolError.serviceUnavailable)
);

/** Tells a pack that can't cover the booking from passes that can't be read. */
export const toPassFundingError = (cause: unknown) =>
  Predicate.isTagged(cause, "EntryPackUnavailableError")
    ? AgentToolError.refused("entry_pack_unavailable")(cause)
    : AgentToolError.passesUnavailable();

export const quoteWithEntryPack = ({
  selection,
  locale,
  passId,
}: {
  readonly selection: QuoteSelection;
  readonly locale: Locale;
  readonly passId: OrderId;
}) =>
  buildEntryPackBookingQuote({
    reservation: selection.reservation,
    passId,
    locale,
  }).pipe(Effect.mapError(toPassFundingError));

export const getFundedReservationUrl = (
  selection: QuoteSelection,
  passId: OrderId
) =>
  getShareableReservationUrl(selection.reservationSelection).pipe(
    Effect.mapError(AgentToolError.unavailable("quote_unavailable")),
    Effect.map((address) => {
      const url = new URL(address);
      url.searchParams.set("pass", passId);
      return url.href;
    })
  );
