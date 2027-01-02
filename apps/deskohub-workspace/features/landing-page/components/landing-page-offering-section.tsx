import Interpolate from "@doist/react-interpolate";
import Link from "next/link";
import type { ReactNode } from "react";
import {
  getWorkspaceMeetingRoomProductTitle,
  getWorkspaceOfficeProductTitle,
  getWorkspaceProductTierTitle,
} from "@/features/checkout/product-catalog.i18n";
import { GlobalReleaseGate } from "@/features/feature-flags/components/global-release-gate";
import { type Locale, m } from "@/features/i18n";
import { isMeetingRoomPageEnabled } from "@/features/meeting-room/backend/meeting-room-release-gate.server";
import { isOfficePageEnabled } from "@/features/office/backend/office-release-gate.server";
import { isCoworkPassesPageOpenAfterConnection } from "@/features/passes/backend/cowork-passes-release-gate.server";
import { PassProductMarks } from "@/features/passes/components/pass-product-marks";
import { loadSharedPriceList } from "@/features/pricing/backend/price-list.server";
import { priceSections } from "@/features/pricing/components/public-prices";
import {
  getFamilyStartingPrice,
  getTeamTableStartingPrice,
  type StartingPrice,
} from "@/features/pricing/starting-price";
import { isTeamTablePageEnabled } from "@/features/public-pages/backend/team-table-public-release.server";
import {
  getCoworkReservationPath,
  getMeetingRoomReservationPath,
  getReservationStartPath,
} from "@/features/reservation/routes";
import { Container } from "@/shared/components/container";
import { Button } from "@/shared/components/ui/button";
import { textLink } from "@/shared/components/ui/text-link";

/**
 * What a visitor can book, each with its starting price from the price list
 * and its booking or detail link. Events are mentioned but never offered as
 * bookable, and so are private offices until their booking page is released.
 */
export async function LandingPageOfferingSection({
  locale,
}: {
  locale: Locale;
}) {
  const [
    meetingRoomPageEnabled,
    officePageEnabled,
    teamTablePageEnabled,
    priceList,
  ] = await Promise.all([
    isMeetingRoomPageEnabled(),
    isOfficePageEnabled(),
    isTeamTablePageEnabled(),
    loadSharedPriceList(locale),
  ]);
  const renderPrices = priceSections({ locale, priceList });
  const familyPrice = (kind: "cowork" | "meeting-room" | "office") =>
    renderPrices("catalog", ({ offerings }) => (
      <OfferingPrice
        startingPrice={getFamilyStartingPrice(offerings, kind, locale)}
      />
    ));
  const localePath = `/${locale}`;

  return (
    <section
      aria-labelledby="landing-offering-heading"
      className="@container bg-page-warm text-navy-blue"
    >
      <Container className="grid grid-cols-1 gap-12 py-20 sm:py-28 lg:grid-cols-[minmax(0,0.75fr)_minmax(0,1.25fr)] lg:gap-20">
        <div className="min-w-0">
          <h2
            id="landing-offering-heading"
            className="text-4xl leading-tight text-balance @max-[18rem]:text-2xl @max-[18rem]:hyphens-auto @max-[18rem]:wrap-break-word sm:text-5xl"
          >
            {m.landingOfferingTitle({}, { locale })}
          </h2>
          <p className="mt-6 max-w-md text-lg leading-8 text-navy-blue/74 @max-[18rem]:hyphens-auto @max-[18rem]:wrap-break-word">
            <Interpolate
              string={m.landingOfferingLead({}, { locale })}
              mapping={{
                pricing: (content) => (
                  <Link href={`${localePath}/pricing`} className={textLink()}>
                    {content}
                  </Link>
                ),
              }}
            />
          </p>
        </div>

        <div className="min-w-0">
          <ul className="border-t border-navy-blue/18">
            <OfferingRow
              price={familyPrice("cowork")}
              title={m.landingOfferingCoworkTitle({}, { locale })}
            >
              <p>
                <strong className="font-semibold text-navy-blue">
                  {getWorkspaceProductTierTitle("open-space", locale)}:
                </strong>{" "}
                {m.landingOfferingOpenSpaceText({}, { locale })}
              </p>
              <p>
                <strong className="font-semibold text-navy-blue">
                  {getWorkspaceProductTierTitle("reserved-desk", locale)}:
                </strong>{" "}
                {m.landingOfferingReservedDeskText({}, { locale })}
              </p>
              <OfferingActions>
                <Button asChild size="lg" caps wrap>
                  <Link href={getCoworkReservationPath(locale)}>
                    {m.coworkReservationLink({}, { locale })}
                  </Link>
                </Button>
                <div className="flex min-w-0 max-w-full grow flex-col items-start gap-x-3 gap-y-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between lg:has-[>a+a]:text-callout">
                  <Link
                    href={`${localePath}/coworking`}
                    className={textLink({ className: "max-w-full" })}
                  >
                    {m.landingOfferingCoworkPageLink({}, { locale })}
                  </Link>
                  <GlobalReleaseGate
                    flag="cowork_passes"
                    isEnabled={isCoworkPassesPageOpenAfterConnection}
                  >
                    <Link
                      href={`${localePath}/pricing`}
                      className={textLink({
                        className:
                          "inline-flex max-w-full items-center gap-[0.4em]",
                      })}
                    >
                      <PassProductMarks />
                      <span className="min-w-0 text-balance @max-[18rem]:hyphens-auto @max-[18rem]:wrap-break-word">
                        {m.landingOfferingPassesLink({}, { locale })}
                      </span>
                    </Link>
                  </GlobalReleaseGate>
                </div>
              </OfferingActions>
            </OfferingRow>

            {teamTablePageEnabled && (
              <OfferingRow
                price={renderPrices("tables", ({ prices }) => (
                  <OfferingPrice
                    startingPrice={getTeamTableStartingPrice(prices, locale)}
                  />
                ))}
                title={m.reservationTableProductTitle({}, { locale })}
              >
                <p>{m.landingOfferingTeamTableText({}, { locale })}</p>
                <OfferingActions>
                  <Button asChild size="lg" caps wrap>
                    <Link href={getReservationStartPath(locale, "table")}>
                      {m.landingOfferingTeamTableBookingLink({}, { locale })}
                    </Link>
                  </Button>
                </OfferingActions>
              </OfferingRow>
            )}

            <OfferingRow
              price={familyPrice("meeting-room")}
              title={getWorkspaceMeetingRoomProductTitle(locale)}
            >
              <p>{m.landingOfferingMeetingRoomText({}, { locale })}</p>
              <OfferingActions>
                <Button asChild size="lg" caps wrap>
                  <Link href={getMeetingRoomReservationPath(locale)}>
                    {m.meetingRoomReservationLink({}, { locale })}
                  </Link>
                </Button>
                {meetingRoomPageEnabled && (
                  <Link
                    href={`${localePath}/meeting-room`}
                    className={textLink({ className: "max-w-full" })}
                  >
                    {m.landingOfferingMeetingRoomPageLink({}, { locale })}
                  </Link>
                )}
              </OfferingActions>
            </OfferingRow>

            {officePageEnabled && (
              <OfferingRow
                price={familyPrice("office")}
                title={getWorkspaceOfficeProductTitle(locale)}
              >
                <p>{m.publicOfferingOfficeDescription({}, { locale })}</p>
                <OfferingActions>
                  <Button asChild size="lg" caps wrap>
                    <Link href={getReservationStartPath(locale, "office")}>
                      {m.landingOfferingOfficeBookingLink({}, { locale })}
                    </Link>
                  </Button>
                </OfferingActions>
              </OfferingRow>
            )}

            {/* The TTRPG room is the meeting room, at the same price. */}
            <OfferingRow
              price={familyPrice("meeting-room")}
              title={m.landingOfferingTtrpgTitle({}, { locale })}
            >
              <p>{m.landingOfferingTtrpgText({}, { locale })}</p>
              <OfferingActions>
                <Link
                  href={`${localePath}/ttrpg-room`}
                  className={textLink({ className: "max-w-full" })}
                >
                  {m.landingOfferingTtrpgLink({}, { locale })}
                </Link>
              </OfferingActions>
            </OfferingRow>
          </ul>

          <p className="mt-8 max-w-2xl leading-7 text-navy-blue/74 @max-[18rem]:hyphens-auto @max-[18rem]:wrap-break-word">
            <Interpolate
              string={m.landingOfferingEvents({}, { locale })}
              mapping={{
                contact: (content) => (
                  <Link href={`${localePath}/contact`} className={textLink()}>
                    {content}
                  </Link>
                ),
              }}
            />
            {!officePageEnabled && (
              <> {m.landingOfferingOffices({}, { locale })}</>
            )}
          </p>
        </div>
      </Container>
    </section>
  );
}

function OfferingPrice({
  startingPrice,
}: {
  startingPrice: StartingPrice | undefined;
}) {
  if (!startingPrice) return null;

  return (
    <div className="mt-3 leading-6">
      <p className="font-semibold text-balance">{startingPrice.price}</p>
      {startingPrice.sale && (
        <p className="mt-1 text-sm text-navy-blue/74">{startingPrice.sale}</p>
      )}
    </div>
  );
}

function OfferingRow({
  price,
  title,
  children,
}: {
  price: ReactNode;
  title: string;
  children: ReactNode;
}) {
  return (
    <li className="grid grid-cols-1 gap-4 border-b border-navy-blue/18 py-8 sm:grid-cols-[minmax(9rem,0.6fr)_minmax(0,1.4fr)] sm:gap-8 lg:grid-cols-[minmax(13rem,0.6fr)_minmax(0,1.4fr)]">
      <div className="min-w-0 @max-[18rem]:hyphens-auto @max-[18rem]:wrap-break-word">
        <h3 className="text-2xl leading-tight tracking-[-0.02em] sm:text-3xl">
          {title}
        </h3>
        {price}
      </div>
      <div className="min-w-0 space-y-3 leading-7 text-navy-blue/74 @max-[18rem]:hyphens-auto @max-[18rem]:wrap-break-word">
        {children}
      </div>
    </li>
  );
}

function OfferingActions({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-4 pt-3">
      {children}
    </div>
  );
}
