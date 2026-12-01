import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { AgentToolError } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import {
  type OrderId,
  orderIdSchema,
} from "@deskohub/workspace-domain/features/order/order";
import { Effect, Schema } from "effect";
import { CoworkPassesReleaseGate } from "../passes/backend/cowork-passes-release-gate";
import type { QuoteSelection } from "../reservation/backend/booking-selection";
import { buildEntryPackBookingQuote } from "../reservation/backend/entry-pack-booking-quote";
import { getShareableReservationUrl } from "../reservation/backend/shareable-reservation-url";

export const passFundingField = Schema.optionalKey(
  orderIdSchema.annotate({
    description:
      "Cowork only: the ID of the customer's entry pack from list_passes. Requires the customer's permission to use passes. Leave it out for an ordinary quote or booking.",
  })
);

export const requireAgentPassesOpen = CoworkPassesReleaseGate.isOpen.pipe(
  Effect.filterOrFail(Boolean, AgentToolError.serviceUnavailable)
);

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
  }).pipe(Effect.mapError(AgentToolError.passesUnavailable));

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
