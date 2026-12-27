import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import { getWorkspaceCanonicalUrl } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  workspaceFormattedAddress,
  workspaceGoogleDirectionsUrl,
  workspaceLocationMapEmailWidth,
  workspaceLocationMapImagePath,
} from "@deskohub/workspace-domain/shared/utils/workspace-location-map";
import { Img, Link, Section, Text } from "react-email";
import type { CustomerReservationPlacement } from "../../features/reservation/backend/customer-reservation-placement";
import { WorkspaceEmailLabel } from "./workspace-email-content";

// The hosted map route serves the same image with long-lived caching, so every
// generation references stable bytes instead of embedding a fresh OSM fetch.
const workspaceLocationMapUrl = getWorkspaceCanonicalUrl(
  workspaceLocationMapImagePath
);

// White lucide KeyRound at 2x, hosted like the map so clients can cache it.
// Clients that block images show nothing (empty alt), leaving the label.
const emailKeyIconUrl = getWorkspaceCanonicalUrl("/email/key-round-white.png");

interface ReservationEmailAction {
  readonly button: string;
  readonly url: string;
  /** A line under the button. */
  readonly note?: string;
}

/**
 * Opens the page with the door PIN and says when the PIN shows there. The
 * email never carries the PIN itself.
 */
export const showPinAction = (
  url: string,
  locale: Locale
): ReservationEmailAction => ({
  button: m.reservationShowPinCode({}, { locale }),
  url,
  note: m.reservationEmailPinTiming({}, { locale }),
});

/** The reservation's primary button, with its table underneath when known. */
export function ReservationEmailActionPanel({
  action,
  table,
  locale,
  openSpace,
}: {
  readonly action: ReservationEmailAction;
  readonly table?: CustomerReservationPlacement["table"];
  readonly locale: Locale;
  readonly openSpace?: boolean;
}) {
  return (
    <Section className="mt-6 overflow-hidden rounded-[22px] border border-[#d8d9e4]">
      <Section
        bgcolor="#00024f"
        className="bg-navy px-4 py-6 text-center sm:px-6"
        style={{ backgroundColor: "#00024f" }}
      >
        <Link
          className="inline-block rounded-full px-7 py-3 text-[14px] font-bold leading-[20px] text-white no-underline"
          href={action.url}
          style={{ backgroundColor: "#b83b06", color: "#ffffff" }}
        >
          <Img
            alt=""
            height="16"
            src={emailKeyIconUrl}
            style={{
              border: 0,
              display: "inline-block",
              marginRight: "8px",
              verticalAlign: "-3px",
            }}
            width="16"
          />
          {action.button}
        </Link>
        {action.note && (
          <Text className="m-0 mt-4 text-[14px] leading-[22px] text-white">
            {action.note}
          </Text>
        )}
      </Section>
      {table && (
        <Section className="border-t-4 border-aquamarine bg-[#e9fff6] px-5 py-5 text-center">
          <WorkspaceEmailLabel>
            {
              {
                assigned: m.checkoutEmailTableNumberLabel({}, { locale }),
                shared: m.checkoutEmailTablesLabel({}, { locale }),
              }[table.mode]
            }
          </WorkspaceEmailLabel>
          <Text
            className={
              {
                assigned:
                  "m-0 mt-1 text-[48px] font-bold leading-[54px] text-navy",
                shared:
                  "m-0 mt-1 break-words text-[18px] font-bold leading-[26px] text-navy",
              }[table.mode]
            }
            style={
              table.mode === "shared" ? { overflowWrap: "anywhere" } : undefined
            }
          >
            {table.name}
          </Text>
        </Section>
      )}
      {openSpace && (
        <Text className="m-0 px-5 py-4 text-[14px] leading-[22px] text-navy">
          {m.reservationOpenSpaceEtiquette({}, { locale })}
        </Text>
      )}
    </Section>
  );
}

/** Where the workspace is, with its map and a directions button. */
export function ReservationEmailLocationPanel({
  locale,
}: {
  readonly locale: Locale;
}) {
  return (
    <Section className="mt-6 overflow-hidden rounded-2xl border border-[#e6ded2] bg-cream">
      <Section className="px-5 py-4">
        <WorkspaceEmailLabel>
          {m.checkoutEmailLocationHeading({}, { locale })}
        </WorkspaceEmailLabel>
        <Link
          className="mt-2 inline-block text-[17px] font-bold leading-[25px] text-navy no-underline"
          href={workspaceGoogleDirectionsUrl}
        >
          {workspaceFormattedAddress}
        </Link>
      </Section>
      <Img
        alt={m.checkoutEmailLocationHeading({}, { locale })}
        className="block h-auto w-full"
        src={workspaceLocationMapUrl}
        width={workspaceLocationMapEmailWidth}
      />
      <Section className="px-5 py-5 text-center">
        <Link
          className="inline-block rounded-full bg-navy px-7 py-3 text-[14px] font-bold leading-[20px] text-white no-underline"
          href={workspaceGoogleDirectionsUrl}
        >
          {m.checkoutEmailLocationMapLink({}, { locale })}
        </Link>
      </Section>
    </Section>
  );
}
