import {
  defaultReservationBillingSelection,
  reservationBillingSelectionInputSchema,
} from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import type { AdvertisedPriceRequest } from "@deskohub/workspace-domain/features/checkout/advertised-price";
import {
  getTableAdvertisedPriceReservation,
  normalizedTableReservationOrderSchema,
} from "@deskohub/workspace-domain/features/reservation/table-reservation";
import {
  tableMinimumSeats,
  tableSeatsSchema,
} from "@deskohub/workspace-domain/features/reservation/table-reservation-product";
import { Result, Schema } from "effect";
import type { CanonicalPromotionCode } from "@/features/discounts";
import { defaultPhoneRegion, type Locale, m } from "@/features/i18n";
import { reservationCustomerSchema } from "@/features/reservation/reservation-contact";
import {
  getTableReservationInterval,
  isTableReservationBookable,
  isTableReservationSlotTime,
} from "@/features/reservation/table-reservation-time";
import {
  checkInviteeEmail,
  type InviteeEmail,
  type ReservationPeople,
} from "@/features/reservation-invitees/reservation-people";
import type { TableBookingSelection } from "./table-booking-selection";

const tableBookingVisitorSchema = Schema.Struct({
  id: Schema.String,
  email: Schema.String,
  needsOwnPin: Schema.Boolean,
});

type TableBookingVisitor = typeof tableBookingVisitorSchema.Type;

const tableBookingPeopleSchema = Schema.Struct({
  contactAttends: Schema.Boolean,
  visitors: Schema.Array(tableBookingVisitorSchema),
});

export type TableBookingPeople = typeof tableBookingPeopleSchema.Type;

export const getTableBookingPeopleSeats = (people: TableBookingPeople) =>
  Number(people.contactAttends) + people.visitors.length;

export const getTableBookingUnemailedGuestCount = (
  people: TableBookingPeople
) => people.visitors.filter((visitor) => !visitor.needsOwnPin).length;

export const toSubmittedReservationPeople = (
  people: TableBookingPeople
): ReservationPeople => ({
  contactAttends: people.contactAttends,
  invitees: people.visitors
    .filter((visitor) => visitor.needsOwnPin)
    .map((visitor) => visitor.email.trim().toLowerCase())
    .filter((email) => email.length > 0),
});

export const createDefaultTableBookingPeople = (
  seats: number = tableMinimumSeats
): TableBookingPeople => {
  const visitorCount = Math.max(tableMinimumSeats - 1, seats - 1);
  return {
    contactAttends: true,
    visitors: Array.from({ length: visitorCount }, (_, index) => ({
      id: `visitor-${index + 1}`,
      email: "",
      needsOwnPin: true,
    })),
  };
};

export const restoreTableBookingPeople = (
  reservationPeople: ReservationPeople,
  seats: number
): TableBookingPeople => {
  const targetSeats = Math.max(
    tableMinimumSeats,
    seats,
    Number(reservationPeople.contactAttends) + reservationPeople.invitees.length
  );
  const visitors: TableBookingVisitor[] = reservationPeople.invitees.map(
    (email, index) => ({
      id: `visitor-${index + 1}`,
      email,
      needsOwnPin: true,
    })
  );
  const unemailedCount = Math.max(
    0,
    targetSeats - Number(reservationPeople.contactAttends) - visitors.length
  );
  for (let index = 0; index < unemailedCount; index += 1) {
    visitors.push({
      id: `visitor-${visitors.length + 1}`,
      email: "",
      needsOwnPin: false,
    });
  }
  return {
    contactAttends: reservationPeople.contactAttends,
    visitors,
  };
};

export const tableBookingFormSchema = (locale: Locale) =>
  Schema.Struct({
    ...reservationCustomerSchema(defaultPhoneRegion(locale)).fields,
    billing: reservationBillingSelectionInputSchema,
    marketingConsent: Schema.Boolean,
    seats: tableSeatsSchema,
    date: Schema.String,
    startTime: Schema.String,
    endTime: Schema.String,
    people: tableBookingPeopleSchema.check(
      Schema.makeFilter((people) => {
        const peopleCount = getTableBookingPeopleSeats(people);
        if (peopleCount < tableMinimumSeats) {
          return m.reservationTableMinPeople({}, { locale });
        }
        const seen: InviteeEmail[] = [];
        for (let index = 0; index < people.visitors.length; index += 1) {
          const visitor = people.visitors[index];
          if (!visitor?.needsOwnPin) continue;
          const checked = checkInviteeEmail(visitor.email, {
            invitees: seen,
          });
          if (Result.isFailure(checked)) {
            const message = {
              invalid: m.officePeopleInvalidEmail,
              duplicate: m.officePeopleDuplicateEmail,
              contact: m.officePeopleContactEmail,
            }[checked.failure]({}, { locale });
            return {
              path: ["visitors", index, "email"],
              issue: message,
            };
          }
          seen.push(checked.success);
        }
        return true;
      })
    ),
  }).check(
    Schema.makeFilter(({ date, startTime, endTime }) => {
      if (!date) {
        return {
          path: ["date"],
          issue: m.reservationTableChooseDate({}, { locale }),
        };
      }
      if (!isTableReservationSlotTime(startTime)) {
        return {
          path: ["startTime"],
          issue: m.reservationTableStartRequired({}, { locale }),
        };
      }
      const interval = getTableReservationInterval(date, startTime, endTime);
      if (!interval) {
        return {
          path: ["endTime"],
          issue: m.reservationTableEndRequired({}, { locale }),
        };
      }
      return (
        isTableReservationBookable(interval, Temporal.Now.instant()) || {
          path: ["startTime"],
          issue: m.reservationValidationTableEnded({}, { locale }),
        }
      );
    }),
    Schema.makeFilter(({ email, people }) => {
      const index = people.visitors.findIndex(
        (visitor) =>
          visitor.needsOwnPin &&
          visitor.email.trim().toLowerCase() === email.trim().toLowerCase()
      );
      return (
        index < 0 || {
          path: ["people", "visitors", index, "email"],
          issue: m.officePeopleContactEmail({}, { locale }),
        }
      );
    })
  );

export type TableBookingFormInput = ReturnType<
  typeof tableBookingFormSchema
>["Encoded"];
export type TableBookingFormData = ReturnType<
  typeof tableBookingFormSchema
>["Type"];

export const getTableBookingOrder = (values: TableBookingFormData) => {
  const interval = getTableReservationInterval(
    values.date,
    values.startTime,
    values.endTime
  );
  if (!interval)
    throw new Error("Validated Team Table booking has no interval.");

  return normalizedTableReservationOrderSchema.make({
    kind: "table",
    ...interval,
    seats: getTableBookingPeopleSeats(values.people),
    name: values.name,
    email: values.email,
    phone: values.phone,
    billing: values.billing ?? defaultReservationBillingSelection,
  });
};

export const getTableBookingPriceRequest = (
  { date, startTime, endTime, seats }: TableBookingSelection,
  {
    locale,
    submittedCode,
  }: {
    readonly locale: Locale;
    readonly submittedCode?: CanonicalPromotionCode;
  }
) => {
  if (!seats) return undefined;
  const interval = getTableReservationInterval(date, startTime, endTime);
  if (
    !interval ||
    !isTableReservationBookable(interval, Temporal.Now.instant())
  )
    return undefined;
  return {
    locale,
    ...(submittedCode && { submittedCode }),
    reservation: getTableAdvertisedPriceReservation({
      kind: "table",
      seats,
      ...interval,
    }),
  } satisfies AdvertisedPriceRequest;
};
