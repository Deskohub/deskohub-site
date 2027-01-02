"use client";

import { type RefObject, useLayoutEffect, useRef } from "react";
import { type Locale, m } from "@/features/i18n";
import { Button } from "@/shared/components/ui/button";
import type { ReservationExistingBooking } from "./use-reservation-checkout";

type RepeatedBooking = Omit<ReservationExistingBooking, "payment"> &
  Partial<Pick<ReservationExistingBooking, "payment">>;

const getCopy = (
  { noOtherPlace, payment }: RepeatedBooking,
  locale: Locale
) => {
  if (noOtherPlace) {
    return {
      title: m.reservationRepeatedFullTitle({}, { locale }),
      description: m.reservationRepeatedFullDescription({}, { locale }),
    };
  }
  return payment === "paid"
    ? {
        title: m.reservationRepeatedPaidTitle({}, { locale }),
        description: m.reservationRepeatedPaidDescription({}, { locale }),
      }
    : {
        title: m.reservationRepeatedPendingTitle({}, { locale }),
        description: m.reservationRepeatedPendingDescription({}, { locale }),
      };
};

/**
 * Asks a customer who would book again what they already have: open that
 * booking, where an unfinished payment goes on, or book another one beside
 * it. It takes the submit button's place, so a second order is always chosen.
 */
export function ReservationRepeatedBooking({
  booking,
  disabled,
  locale,
  onBookAnother,
  takesFocusRef,
}: {
  readonly booking: RepeatedBooking;
  readonly disabled?: boolean;
  readonly locale: Locale;
  readonly onBookAnother?: (
    besidesOrderId: ReservationExistingBooking["orderId"]
  ) => void;
  /**
   * Whether the notice takes the focus as it appears. It remembers whether it
   * had the focus when it goes for a session check. Absent where the customer
   * is still choosing, which keeps their focus.
   */
  readonly takesFocusRef?: RefObject<boolean>;
}) {
  const noticeRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const notice = noticeRef.current;
    if (!takesFocusRef || !notice) return;
    if (takesFocusRef.current) notice.focus();
    return () => {
      takesFocusRef.current = notice.contains(document.activeElement);
    };
  }, [takesFocusRef]);
  const { title, description } = getCopy(booking, locale);

  // Large text on a narrow phone leaves long words little room, so the notice
  // gives up padding and breaks them.
  return (
    <div className="@container">
      <section
        aria-describedby="reservation-repeated-booking-description"
        aria-labelledby="reservation-repeated-booking-title"
        className="space-y-4 wrap-anywhere hyphens-auto rounded-2xl border border-navy-blue/12 bg-navy-blue/4 p-4 text-navy-blue @max-[14rem]:p-2 sm:@min-[14rem]:p-5"
        data-existing-booking={booking.noOtherPlace ? "full" : booking.payment}
        ref={noticeRef}
        tabIndex={-1}
      >
        <div className="space-y-1">
          <h3
            className="text-base font-semibold"
            id="reservation-repeated-booking-title"
          >
            {title}
          </h3>
          <p
            className="text-sm leading-6 text-navy-blue/80"
            id="reservation-repeated-booking-description"
          >
            {description}
          </p>
        </div>
        <div className="flex flex-col gap-3">
          <Button asChild fullWidth size="xl-compact" wrap>
            {/* A new document drops this form, so a booking started from the
              booking's page is a new one. */}
            <a href={booking.bookingUrl} id="reservation-repeated-booking-open">
              {m.reservationRepeatedOpen({}, { locale })}
            </a>
          </Button>
          {!booking.noOtherPlace && onBookAnother && (
            <Button
              disabled={disabled}
              fullWidth
              id="reservation-repeated-booking-another"
              onClick={() => onBookAnother(booking.orderId)}
              size="xl-compact"
              type="button"
              variant="secondary"
              wrap
            >
              {m.reservationRepeatedAnother({}, { locale })}
            </Button>
          )}
        </div>
      </section>
    </div>
  );
}
