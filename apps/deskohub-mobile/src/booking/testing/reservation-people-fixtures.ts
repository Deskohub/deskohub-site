import { testEmailAddress } from "@deskohub/test-email";
import type { ReservationPeople } from "../selection/reservation-people";

/** `count` people on an office's list: You and invited addresses, or no one. */
export const reservationPeopleOf = (count: number): ReservationPeople =>
  count === 0
    ? { contactAttends: false, invitees: [] }
    : {
        contactAttends: true,
        invitees: Array.from({ length: count - 1 }, (_, index) =>
          testEmailAddress(`person${index}`)
        ),
      };
