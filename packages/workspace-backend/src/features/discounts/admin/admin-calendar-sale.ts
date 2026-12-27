import type {
  GoogleCalendarEvent,
  GoogleCalendarEventDateTime,
} from "@deskohub/google-calendar";
import { untitledCalendarEventTitle } from "@deskohub/workspace-domain/features/discounts/admin/calendar-sale-title";
import {
  type StoredDiscountId,
  storedDiscountIdSchema,
} from "@deskohub/workspace-domain/features/discounts/persistence-contracts";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  type InstantInterval,
  instantIntervalsOverlap,
  parseInstant,
  plainDateSpanToInstants,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, Option, Schema } from "effect";
import type { SalesCalendarId } from "../../../shared/calendar-resource-config";
import { getAllDayEventLastDay, readCalendarSale } from "../calendar-sale";
import type {
  AdminCalendarSale,
  AdminDiscount,
} from "./discount-administration.service";

/**
 * A sales Calendar event as the administration lists it, with the discount
 * its description names and whether customers can get it. An all-day event
 * ends on its last day. Missing event fields fall back to placeholders.
 */
export const toAdminCalendarSale = Effect.fn("AdminCalendarSale.fromEvent")(
  (input: {
    readonly calendarId: SalesCalendarId;
    readonly calendarUrl: string;
    readonly discounts: readonly AdminDiscount[];
    readonly event: GoogleCalendarEvent;
  }) =>
    canCustomersGetSale(input).pipe(
      Effect.map((canGetSale): AdminCalendarSale => {
        const { event } = input;
        const description = event.description?.trim() ?? "";
        const association = toCalendarSaleAssociation(
          description,
          input.discounts
        );

        return {
          eventReference: event.id ?? event.iCalUID ?? undefined,
          title: event.summary?.trim() || untitledCalendarEventTitle,
          description,
          start: event.start?.date ?? event.start?.dateTime ?? "Unknown start",
          end: getCalendarEventEnd(event.end),
          status: event.status ?? "unknown",
          eventUrl: event.htmlLink ?? input.calendarUrl,
          association:
            association.kind === "associated" && !canGetSale
              ? { ...association, withheldFromCustomers: true }
              : association,
        };
      })
    )
);

/** Whether the customer side reads the event as a sale. */
const canCustomersGetSale = (input: Parameters<typeof readCalendarSale>[0]) =>
  readCalendarSale(input).pipe(
    Effect.map(Option.isSome),
    Effect.orElseSucceed(() => false)
  );

/** An all-day event's last day, else a timed one's end date-time. */
const getCalendarEventEnd = (end: GoogleCalendarEventDateTime | undefined) =>
  end?.date
    ? getAllDayEventLastDay(end.date)
    : (end?.dateTime ?? "Unknown end");

/**
 * Whether an event runs at any time on the Workspace calendar days from
 * `from` to `to`, both included. An event without readable times counts.
 */
export const isCalendarEventInDateRange = (
  event: Pick<GoogleCalendarEvent, "start" | "end">,
  range: { readonly from: Temporal.PlainDate; readonly to: Temporal.PlainDate }
) =>
  Option.match(getCalendarEventInterval(event), {
    onNone: () => true,
    onSome: (interval) =>
      instantIntervalsOverlap(
        interval,
        toWorkspaceDaysInterval(range.from, range.to)
      ),
  });

const getCalendarEventInterval = ({
  start,
  end,
}: Pick<
  GoogleCalendarEvent,
  "start" | "end"
>): Option.Option<InstantInterval> =>
  start?.date && end?.date
    ? Option.some(
        toWorkspaceDaysInterval(
          Temporal.PlainDate.from(start.date),
          Temporal.PlainDate.from(getAllDayEventLastDay(end.date))
        )
      )
    : Option.all({
        startsAt: parseInstant(start?.dateTime ?? ""),
        endsAt: parseInstant(end?.dateTime ?? ""),
      });

const toWorkspaceDaysInterval = (
  startsOn: Temporal.PlainDate,
  endsOn: Temporal.PlainDate
) =>
  plainDateSpanToInstants({
    startsOn,
    endsOn,
    timeZone: workspaceSiteConstants.location.timeZone,
  });

/** The discount a sale's description names: exactly one discount UUID. */
const toCalendarSaleAssociation = (
  description: string,
  discounts: readonly AdminDiscount[]
): AdminCalendarSale["association"] => {
  if (description.length === 0) return { kind: "missing-description" };

  return Option.match(
    Schema.decodeUnknownOption(storedDiscountIdSchema)(
      description.toLowerCase()
    ),
    {
      onNone: () => ({ kind: "invalid-description" }),
      onSome: (discountId) => toDiscountAssociation(discountId, discounts),
    }
  );
};

const toDiscountAssociation = (
  discountId: StoredDiscountId,
  discounts: readonly AdminDiscount[]
): AdminCalendarSale["association"] => {
  const discount = discounts.find(({ id }) => id === discountId);

  return discount
    ? {
        kind: "associated",
        discountId: discount.id,
        discountLabel: discount.labels["en-US"],
      }
    : { kind: "missing-discount", discountId };
};
