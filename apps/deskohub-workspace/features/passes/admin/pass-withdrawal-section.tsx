import { formatAdministrationPlainDate } from "@/features/administration/formatters";
import { m } from "@/features/administration/i18n";
import {
  WithdrawalSettlementBadge,
  WithdrawalSteps,
} from "@/features/administration/withdrawal-steps";
import type { Locale } from "@/features/i18n";
import { cn } from "@/shared/utils";
import type { AdminPassDetail } from "./pass-reads";
import { PassWithdrawalRetry } from "./pass-withdrawal-retry";

type PassWithdrawalProgress = NonNullable<
  AdminPassDetail["withdrawalProgress"]
>;

const blockerGuidance = {
  "pass-change": m.passesWithdrawalBlockedByChange,
  "dotypos-unavailable": m.passesWithdrawalDotyposUnavailable,
} as const;

export const formatDates = (dates: readonly string[], locale: Locale) =>
  new Intl.ListFormat(locale).format(
    [...new Set(dates)].map((date) =>
      formatAdministrationPlainDate(date, locale)
    )
  );

const dayGuidance = (
  { bookedOn, date, reason }: PassWithdrawalProgress["days"][number],
  locale: Locale
) => {
  switch (reason) {
    case "not-cancelled":
      return m.passesWithdrawalDayNotCancelled({}, { locale });
    case "moved-to-kept-day":
      return m.passesWithdrawalDayMovedToKept(
        { date: formatAdministrationPlainDate(bookedOn[0] ?? date, locale) },
        { locale }
      );
    case "two-bookings":
      return m.passesWithdrawalDayTwoBookings({}, { locale });
    case "booking-not-found":
      return m.passesWithdrawalDayNotFound({}, { locale });
    case "desk-move":
      return m.passesWithdrawalDayDeskMove({}, { locale });
  }
};

/** Where to find the booking in Dotypos, when staff moved it to another date. */
export function BookedOn({
  bookedOn,
  date,
  locale,
}: {
  readonly bookedOn: readonly string[];
  readonly date: string;
  readonly locale: Locale;
}) {
  if (bookedOn.every((booked) => booked === date)) return null;
  return (
    <p className="mt-0.5 font-normal">
      {m.passesWithdrawalBookedOn(
        { dates: formatDates(bookedOn, locale) },
        { locale }
      )}
    </p>
  );
}

/**
 * A customer's withdrawal from the pass until it finishes: how far it got,
 * and once it's held up, what holds it up and what to do about it. A finished
 * one shows only when it left bookings in Dotypos.
 */
export function PassWithdrawalSection({
  locale,
  withdrawal,
}: {
  readonly locale: Locale;
  readonly withdrawal: PassWithdrawalProgress;
}) {
  const { blocker, days, givenAwayDays, isHeldUp, settlement } = withdrawal;
  if (settlement === "settled" && givenAwayDays.length === 0) return null;

  return (
    <section
      aria-labelledby="pass-withdrawal-heading"
      className={cn(
        "rounded-xl border bg-white p-5 sm:p-6",
        isHeldUp ? "border-danger-muted" : "border-navy-blue/10"
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl" id="pass-withdrawal-heading">
          {m.administrationWithdrawalHeading({}, { locale })}
        </h2>
        <WithdrawalSettlementBadge
          locale={locale}
          settlement={isHeldUp ? "needs_attention" : settlement}
        />
      </div>
      <PassWithdrawalRetry locale={locale} passId={withdrawal.passId}>
        {isHeldUp && (
          <>
            <p className="font-semibold">
              {m.passesWithdrawalHeldTitle({}, { locale })}
            </p>
            <p className="mt-1">
              {(blocker
                ? blockerGuidance[blocker]
                : m.passesWithdrawalHeldBody)({}, { locale })}
            </p>
          </>
        )}
      </PassWithdrawalRetry>
      {isHeldUp && days.length > 0 && (
        <>
          <WithdrawalSubheading>
            {m.passesWithdrawalDaysLeft({}, { locale })}
          </WithdrawalSubheading>
          <ul className="mt-2 divide-y divide-navy-blue/10 rounded-lg border border-navy-blue/10 text-sm">
            {days.map((day) => (
              <li className="px-4 py-3" key={day.date}>
                <p className="font-semibold">
                  {formatAdministrationPlainDate(day.date, locale)}
                </p>
                <BookedOn {...day} locale={locale} />
                <p className="mt-0.5 text-navy-blue/70">
                  {dayGuidance(day, locale)}
                </p>
              </li>
            ))}
          </ul>
        </>
      )}
      {givenAwayDays.length > 0 && (
        <>
          <WithdrawalSubheading>
            {m.passesWithdrawalKeptTitle({}, { locale })}
          </WithdrawalSubheading>
          <p className="mt-2 text-sm text-navy-blue/70">
            {m.passesWithdrawalKeptBody({}, { locale })}
          </p>
          <ul className="mt-1 text-sm font-semibold">
            {givenAwayDays.map((day) => (
              <li key={day.date}>
                {formatAdministrationPlainDate(day.date, locale)}
                <BookedOn {...day} locale={locale} />
              </li>
            ))}
          </ul>
        </>
      )}
      <WithdrawalSteps
        cancellationLabel={m.passesWithdrawalStepCancellation({}, { locale })}
        locale={locale}
        steps={withdrawal.steps}
      />
    </section>
  );
}

function WithdrawalSubheading({ children }: { readonly children: string }) {
  return (
    <h3 className="mt-6 text-xs font-semibold uppercase tracking-[0.12em] text-navy-blue/55">
      {children}
    </h3>
  );
}
