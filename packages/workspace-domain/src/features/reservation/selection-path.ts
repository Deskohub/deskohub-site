import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import { Match } from "effect";
import { coworkSelectionLink } from "./cowork-selection-link";
import { meetingRoomSelectionLink } from "./meeting-room-selection-link";
import { officeSelectionLink } from "./office-selection-link";
import { setReservationSelectionSearchParams } from "./reservation-checkout-query";
import {
  getReservationStartPath,
  getShareableReservationStartPath,
} from "./routes";
import type { LinkedSelection } from "./selection-link";
import { tableSelectionLink } from "./table-selection-link";

/**
 * A selection a reservation page link names, in any family. Parameters it
 * leaves out stay open for the page to fill.
 */
export type ReservationSelection =
  | LinkedSelection<typeof coworkSelectionLink>
  | LinkedSelection<typeof meetingRoomSelectionLink>
  | LinkedSelection<typeof officeSelectionLink>
  | LinkedSelection<typeof tableSelectionLink>;

const getSelectionSearchParams = (selection: ReservationSelection) => {
  const searchParams = new URLSearchParams();
  setReservationSelectionSearchParams(
    searchParams,
    Match.value(selection).pipe(
      Match.discriminatorsExhaustive("kind")({
        cowork: coworkSelectionLink.write,
        "meeting-room": meetingRoomSelectionLink.write,
        office: officeSelectionLink.write,
        table: tableSelectionLink.write,
      })
    )
  );
  return searchParams;
};

/** A reservation page path in the app that opens with the selection prefilled. */
export const getSelectionPath = (
  locale: Locale,
  selection: ReservationSelection
) =>
  getReservationStartPath(
    locale,
    selection.kind,
    getSelectionSearchParams(selection)
  );

/**
 * A reservation page path without a locale prefix, for links shared outside
 * the app: the proxy opens them in the recipient's language.
 */
export const getShareableSelectionPath = (selection: ReservationSelection) =>
  getShareableReservationStartPath(
    selection.kind,
    getSelectionSearchParams(selection)
  );
