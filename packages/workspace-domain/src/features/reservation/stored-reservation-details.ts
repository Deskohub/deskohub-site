import { Match } from "effect";
import { getStoredCoworkReservationDetails } from "./cowork-reservation-product";
import { getMeetingRoomEarlySetupField } from "./meeting-room-early-setup";
import type { NormalizedReservationOrder } from "./normalized-reservation-order";
import { getWorkspaceOfficeProductIdentity } from "./office-reservation";
import { getOfficeReservationDayCount } from "./office-reservation-pricing";
import type { StoredWorkspaceReservationDetails } from "./persistence-contracts";
import { getTableReservationProductIdentity } from "./table-reservation-pricing";

export const getStoredWorkspaceReservationDetails = (
  // Historical recovery paths pass full normalized orders, so every stored
  // cowork tier stays decodable here even though public order issuance only
  // produces the saleable offers.
  reservation: NormalizedReservationOrder
): StoredWorkspaceReservationDetails =>
  Match.value(reservation).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: getStoredCoworkReservationDetails,
      "meeting-room": ({ duration, earlySetup }) => ({
        kind: "meeting-room" as const,
        duration,
        ...getMeetingRoomEarlySetupField({ earlySetup }),
      }),
      office: (reservation) =>
        getWorkspaceOfficeProductIdentity({
          seats: reservation.seats,
          dayCount: getOfficeReservationDayCount(reservation),
        }),
      table: getTableReservationProductIdentity,
    })
  );
