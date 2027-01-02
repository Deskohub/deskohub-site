import { KeyRound } from "lucide-react";
import Link from "next/link";
import { getAccountSectionPath } from "@/features/account/routes";
import { CheckoutFlowLayout } from "@/features/checkout/components/checkout-flow-layout";
import {
  getWorkspaceOfficeProductTitle,
  getWorkspaceTableProductTitle,
} from "@/features/checkout/product-catalog.i18n";
import { getContactPageHref } from "@/features/contact/components/contact-page-link";
import type { Locale } from "@/features/i18n";
import { m } from "@/features/i18n";
import type { ReservationAccessViewModel } from "@/features/reservation/backend/reservation-access.service";
import {
  formatReservationDisplayDateTime,
  formatReservationDisplayDateTimeRange,
} from "@/features/reservation/reservation-date";
import { reservationStatusPath } from "@/features/reservation/routes";
import { RouteAutoRefresh } from "@/shared/components/route-auto-refresh";
import { Button } from "@/shared/components/ui/button";
import { KeptUpcomingAccess } from "./kept-upcoming-access";
import { ReservationAccessAddress } from "./reservation-access-address";

type ReservationAccessPageProps = {
  readonly access: ReservationAccessViewModel;
  readonly locale: Locale;
  readonly orderId: string;
  readonly presentation?: "page" | "modal";
};

const formatAccessDay = (day: string, locale: Locale) =>
  Temporal.PlainDate.from(day).toLocaleString(locale, {
    year: "numeric",
    month: "numeric",
    day: "numeric",
  });

function formatAccessWindow(
  access: Extract<
    ReservationAccessViewModel,
    { state: "available" | "upcoming" }
  >,
  locale: Locale
) {
  if (access.teamTable) {
    return m.reservationAccessTeamTableBookedFor(
      {
        period: formatReservationDisplayDateTimeRange(
          access.accessStartsAt,
          access.accessEndsAt,
          locale
        ),
      },
      { locale }
    );
  }

  const days = access.accessDays;
  if (!days) {
    return m.reservationAccessLead(
      {
        startsAt: formatReservationDisplayDateTime(
          access.accessStartsAt,
          locale
        ),
        endsAt: formatReservationDisplayDateTime(access.accessEndsAt, locale),
      },
      { locale }
    );
  }

  const startsOn = formatAccessDay(days.from, locale);
  return days.from === days.through
    ? m.reservationAccessDatesSingle({ date: startsOn }, { locale })
    : m.reservationAccessDatesRange(
        { startsOn, endsOn: formatAccessDay(days.through, locale) },
        { locale }
      );
}

export function ReservationAccessPage({
  access,
  locale,
  orderId,
  presentation = "page",
}: ReservationAccessPageProps) {
  const isGuest =
    access.state !== "invalid_link" && access.viewer === "invitee";
  const bookerName =
    access.state === "available" || access.state === "upcoming"
      ? access.bookedBy?.name
      : undefined;
  const teamTable =
    access.state === "invalid_link" ? undefined : access.teamTable;
  const product = teamTable
    ? getWorkspaceTableProductTitle(locale)
    : getWorkspaceOfficeProductTitle(locale);
  const reopensLink = access.state === "invalid_link" && access.reopenLink;
  const title = {
    available: m.reservationAccessTitle({}, { locale }),
    upcoming: m.reservationAccessUpcomingTitle({}, { locale }),
    invalid_link: reopensLink
      ? m.reservationAccessReopenLinkTitle({}, { locale })
      : m.reservationAccessInvalidLinkTitle({}, { locale }),
    unavailable: m.reservationAccessUnavailableTitle({}, { locale }),
  }[access.state];

  const content = (
    <section
      className={
        presentation === "modal"
          ? "bg-white text-navy-blue"
          : "overflow-hidden rounded-hero border border-white/55 bg-white/94 text-navy-blue shadow-panel-lg backdrop-blur-sm"
      }
      data-reservation-access=""
    >
      <div className="p-6 sm:p-10">
        <div className="flex flex-wrap items-center gap-4 sm:gap-6">
          <div className="flex size-13 shrink-0 items-center justify-center rounded-full bg-aquamarine-green/14 text-aquamarine-ink ring-8 ring-aquamarine-green/8 sm:size-16">
            <KeyRound className="size-8 sm:size-9" aria-hidden="true" />
          </div>
          <div className="min-w-[min(100%,12rem)] flex-1 hyphens-auto wrap-break-word">
            <h1 className="text-balance text-title leading-none sm:text-5xl">
              {title}
            </h1>
            {isGuest && (
              <p
                className="mt-3 text-lg text-navy-blue/70 sm:text-xl"
                data-reservation-access-booked-by=""
              >
                {bookerName
                  ? m.reservationAccessGuestBookedBy(
                      {
                        product,
                        name: bookerName,
                      },
                      { locale }
                    )
                  : product}
              </p>
            )}
            {teamTable?.name && (
              <p className="mt-3 text-lg text-navy-blue/70 sm:text-xl">
                {m.reservationAssignedTableLabel({}, { locale })}{" "}
                <span className="font-semibold">{teamTable.name}</span>
              </p>
            )}
            {access.state === "upcoming" && (
              <p
                className="mt-5 text-lg leading-8 text-navy-blue/70"
                data-reservation-access-upcoming=""
              >
                {m.reservationAccessUpcomingLead(
                  {
                    shownFrom: formatReservationDisplayDateTime(
                      access.codeShownFrom,
                      locale
                    ),
                  },
                  { locale }
                )}
              </p>
            )}
            {access.state === "invalid_link" && (
              <p className="mt-5 text-lg leading-8 text-navy-blue/70">
                {reopensLink
                  ? m.reservationAccessReopenLinkLead({}, { locale })
                  : m.reservationAccessInvalidLinkLead({}, { locale })}
              </p>
            )}
            {access.state === "unavailable" && (
              <p className="mt-5 text-lg leading-8 text-navy-blue/70">
                {m.reservationAccessUnavailableLead({}, { locale })}
              </p>
            )}
          </div>
        </div>

        {access.state === "available" && (
          <div className="mt-10 sm:mt-12">
            <output
              aria-label={Array.from(access.code).join(" ")}
              className="flex flex-wrap justify-center gap-[clamp(0.25rem,1.5vw,0.75rem)]"
              data-ph-mask=""
              data-ph-no-capture=""
              data-reservation-access-code=""
            >
              {Array.from(access.code).map((character, index) => (
                <span
                  aria-hidden="true"
                  className="grid h-[clamp(3.75rem,16vw,5.75rem)] w-[clamp(1.5rem,7.5vw,4rem)] place-items-center rounded-xl bg-navy-blue/5 font-mono text-[clamp(1.35rem,6vw,2.6rem)] font-medium tabular-nums text-navy-blue"
                  // biome-ignore lint/suspicious/noArrayIndexKey: Access-code characters are positional and may repeat.
                  key={`${index}-${character}`}
                >
                  {character}
                </span>
              ))}
            </output>

            <p className="mt-10 text-center font-mono text-sm text-navy-blue/60 sm:mt-14">
              {formatAccessWindow(access, locale)}
            </p>
          </div>
        )}

        {access.state === "upcoming" && (
          <>
            {/* A page left open shows the PIN by itself once the day starts. */}
            <RouteAutoRefresh
              enabled={false}
              intervalMs={30_000}
              refreshAt={access.codeShownFrom.toString()}
              refreshOnFocus
              whenReachable
            />
            <p className="mt-10 text-center font-mono text-sm text-navy-blue/60">
              {formatAccessWindow(access, locale)}
            </p>
          </>
        )}

        {isGuest && <ReservationAccessAddress locale={locale} />}
        <ReservationAccessActions
          access={access}
          locale={locale}
          orderId={orderId}
        />
      </div>
    </section>
  );

  const page =
    presentation === "modal" ? (
      content
    ) : (
      <CheckoutFlowLayout
        activeStepKey="complete"
        locale={locale}
        // An invited person never went through checkout, so the page shows no steps.
        steps={isGuest ? false : undefined}
      >
        {content}
      </CheckoutFlowLayout>
    );

  return (
    <KeptUpcomingAccess
      isUpcoming={access.state === "upcoming"}
      isReadFailure={
        access.state === "unavailable" && access.reason === "lookup-failed"
      }
    >
      {page}
    </KeptUpcomingAccess>
  );
}

// Where the page leads. Only a booker's status page opens from here: an
// invited person has none, and without a working link it stays closed.
function ReservationAccessActions({
  access,
  locale,
  orderId,
}: Pick<ReservationAccessPageProps, "access" | "locale" | "orderId">) {
  const isInvalidLink = access.state === "invalid_link";
  const showsStatus = !isInvalidLink && access.viewer !== "invitee";
  const showsContact = isInvalidLink || access.state === "unavailable";
  if (!(showsStatus || showsContact)) return null;

  return (
    <div className="mt-8 flex flex-wrap justify-center gap-3 sm:mt-10">
      {isInvalidLink && (
        <Button asChild variant="secondary" size="lg" wrap>
          <Link
            href={getAccountSectionPath(locale, "reservations")}
            prefetch={false}
          >
            {m.emailLinkMyReservations({}, { locale })}
          </Link>
        </Button>
      )}
      {showsStatus && (
        <Button asChild variant="secondary" size="lg" wrap>
          <Link
            href={`/${locale}${reservationStatusPath}/${encodeURIComponent(orderId)}`}
            prefetch={false}
          >
            {m.checkoutStatusSummaryTitle({}, { locale })}
          </Link>
        </Button>
      )}
      {showsContact && (
        <Button asChild variant="secondary" size="lg" wrap>
          <Link
            href={getContactPageHref(
              locale,
              // The address alone proves no booking, so only a booking the
              // visitor may see is named.
              isInvalidLink
                ? {}
                : {
                    message: m.checkoutStatusContactOrderReference(
                      { orderId },
                      { locale }
                    ),
                  }
            )}
            prefetch={false}
          >
            {m.landingFooterContactCta({}, { locale })}
          </Link>
        </Button>
      )}
    </div>
  );
}
