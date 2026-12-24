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
import { loadHeldPassChanges } from "./pass-page-data.server";
import { BookedOn, formatDates } from "./pass-withdrawal-section";

type UnreleasedPass = Awaited<
  ReturnType<typeof loadHeldPassChanges>
>["unreleased"]["passes"][number];

/**
 * Keeps pass changes that didn't finish, and ended passes whose bookings
 * remain, in front of administrators until they're done. Renders nothing when
 * there are none.
 */
export async function PassChangeAttention({
  locale,
}: {
  readonly locale: Locale;
}) {
  const [{ total, changes, unreleased }, canOpenPass] = await Promise.all([
    loadHeldPassChanges(),
    isAdminPassViewsOpen(),
  ]);

  return (
    <>
      {total > 0 && (
        <AdministrationAlert className="mb-6" status="error">
          <p className="font-semibold">
            {m.passesHeldChangesTitle({ count: total }, { locale })}
          </p>
          <p>{m.passesHeldChangesDescription({}, { locale })}</p>
          <ul className="mt-1">
            {changes.map(({ passId, product, change, requestedAt }) => {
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
                </li>
              );
            })}
          </ul>
        </AdministrationAlert>
      )}
      {unreleased.total > 0 && (
        <AdministrationAlert className="mb-6" status="error">
          <p className="font-semibold">
            {m.passesUnreleasedTitle({ count: unreleased.total }, { locale })}
          </p>
          <p>{m.passesUnreleasedDescription({}, { locale })}</p>
          <ul className="mt-1 space-y-2">
            {unreleased.passes.map(({ passId, validFrom, days }) => (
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
      )}
    </>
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

/** Why each day still has a booking; days nothing tells apart share a line. */
function UnreleasedDays({
  days,
  locale,
}: {
  readonly days: UnreleasedPass["days"];
  readonly locale: Locale;
}) {
  const datesOf = (reason: UnreleasedPass["days"][number]["reason"]) =>
    days.flatMap((day) => (day.reason === reason ? [day.date] : []));
  const groups = [
    [datesOf("booking-not-found"), m.passesUnreleasedNotFound],
    [datesOf("not-cancelled"), m.passesUnreleasedNotCancelled],
  ] as const;
  return (
    <ul className="mt-0.5 list-disc space-y-1 pl-5">
      {days.map(
        (day) =>
          day.reason === "two-bookings" && (
            <li key={day.date}>
              <p className="font-semibold">
                {formatAdministrationPlainDate(day.date, locale)}
              </p>
              <BookedOn {...day} locale={locale} />
              <p>{m.passesUnreleasedTwoBookings({}, { locale })}</p>
            </li>
          )
      )}
      {groups.map(
        ([dates, guidance]) =>
          dates[0] && (
            <li key={dates[0]}>
              <p className="font-semibold">{formatDates(dates, locale)}</p>
              <p>{guidance({}, { locale })}</p>
            </li>
          )
      )}
    </ul>
  );
}
