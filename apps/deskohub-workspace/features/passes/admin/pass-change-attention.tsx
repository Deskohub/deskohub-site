import { AdministrationLink } from "@/features/administration/admin-link";
import { administrationHref } from "@/features/administration/administration-href";
import {
  formatAdministrationDateTime,
  formatAdministrationPlainDate,
} from "@/features/administration/formatters";
import { m } from "@/features/administration/i18n";
import { AdministrationAlert } from "@/features/administration/notice";
import type { Locale } from "@/features/i18n";
import { isAdminPassViewsOpen } from "./pass-admin-access.server";
import { passChangeLabels } from "./pass-change-labels";
import {
  loadHeldPassChanges,
  loadUnreleasedPasses,
} from "./pass-page-data.server";
import { BookedOn, formatDates } from "./pass-withdrawal-section";
import { UndecidedPackBookings } from "./undecided-pack-bookings";

type UnreleasedPass = Awaited<
  ReturnType<typeof loadUnreleasedPasses>
>["passes"][number];
type UnreleasedDay = UnreleasedPass["days"][number];

/**
 * Keeps pass changes that didn't finish in front of administrators until they
 * do. Renders nothing when none is held up.
 */
export async function PassChangeAttention({
  locale,
}: {
  readonly locale: Locale;
}) {
  const [{ total, changes }, canOpenPass] = await Promise.all([
    loadHeldPassChanges(),
    isAdminPassViewsOpen(),
  ]);
  if (total === 0) return null;

  return (
    <AdministrationAlert className="mb-6" status="error">
      <p className="font-semibold">
        {m.passesHeldChangesTitle({ count: total }, { locale })}
      </p>
      <p>{m.passesHeldChangesDescription({}, { locale })}</p>
      <ul className="mt-1">
        {changes.map((held) => {
          const { passId, product, change, requestedAt } = held;
          const label = m.passesHeldChangesItem(
            {
              product: (product === "unlimited"
                ? m.passesUnlimited
                : m.passesEntryPack)({}, { locale }),
              change: passChangeLabels[change]({}, { locale }),
              time: formatAdministrationDateTime(requestedAt, locale),
            },
            { locale }
          );
          return (
            <li key={passId}>
              <PassLink canOpenPass={canOpenPass} passId={passId}>
                {label}
              </PassLink>
              <UndecidedPackBookings
                bookings={held.undecidedBookings}
                locale={locale}
              />
            </li>
          );
        })}
      </ul>
    </AdministrationAlert>
  );
}

/**
 * Keeps ended passes whose bookings remain in front of administrators until
 * they're released. Its answer can wait for Dotypos, so it needs its own
 * Suspense boundary.
 */
export async function UnreleasedPassAttention({
  locale,
}: {
  readonly locale: Locale;
}) {
  const [{ total, passes }, canOpenPass] = await Promise.all([
    loadUnreleasedPasses(),
    isAdminPassViewsOpen(),
  ]);
  if (total === 0) return null;

  return (
    <AdministrationAlert className="mb-6" status="error">
      <p className="font-semibold">
        {m.passesUnreleasedTitle({ count: total }, { locale })}
      </p>
      <p>{m.passesUnreleasedDescription({}, { locale })}</p>
      <ul className="mt-1 space-y-2">
        {passes.map(({ passId, validFrom, days }) => (
          <li key={passId}>
            <PassLink canOpenPass={canOpenPass} passId={passId}>
              {m.passesUnreleasedItem(
                {
                  product: m.passesUnlimited({}, { locale }),
                  date: formatAdministrationPlainDate(validFrom, locale),
                },
                { locale }
              )}
            </PassLink>
            <UnreleasedDays days={days} locale={locale} />
          </li>
        ))}
      </ul>
    </AdministrationAlert>
  );
}

function PassLink({
  canOpenPass,
  children,
  passId,
}: {
  readonly canOpenPass: boolean;
  readonly children: string;
  readonly passId: UnreleasedPass["passId"];
}) {
  if (!canOpenPass) return children;
  return (
    <AdministrationLink
      className="font-semibold underline underline-offset-4"
      href={administrationHref("/[locale]/admin/passes/[passId]", { passId })}
    >
      {children}
    </AdministrationLink>
  );
}

const unreleasedGuidance = {
  "two-bookings": m.passesUnreleasedTwoBookings,
  "booking-not-found": m.passesUnreleasedNotFound,
  "not-cancelled": m.passesUnreleasedNotCancelled,
  "desk-move": m.passesWithdrawalDayDeskMove,
  // The list leaves these out: the booking rightly stays.
  "moved-to-kept-day": undefined,
} as const;

/**
 * Why each day still has a booking. Days that need the same done share a line;
 * one whose booking is elsewhere in Dotypos gets its own, with those dates.
 */
function UnreleasedDays({
  days,
  locale,
}: {
  readonly days: readonly UnreleasedDay[];
  readonly locale: Locale;
}) {
  const isElsewhere = ({ bookedOn, date, reason }: UnreleasedDay) =>
    reason === "two-bookings" || bookedOn.some((booked) => booked !== date);
  const groups = Map.groupBy(days, (day) =>
    isElsewhere(day) ? day.date : day.reason
  );
  return (
    <ul className="mt-0.5 list-disc space-y-1 pl-5">
      {[...groups].map(([key, [day, ...others]]) => {
        const guidance = day && unreleasedGuidance[day.reason];
        return (
          guidance && (
            <li key={key}>
              <p className="font-semibold">
                {formatDates(
                  [day, ...others].map(({ date }) => date),
                  locale
                )}
              </p>
              {isElsewhere(day) && <BookedOn {...day} locale={locale} />}
              <p>{guidance({}, { locale })}</p>
            </li>
          )
        );
      })}
    </ul>
  );
}
