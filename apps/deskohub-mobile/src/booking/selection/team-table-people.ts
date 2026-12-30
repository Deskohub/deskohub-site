import { isEmailAddress } from "../../auth/email-address";
import type { ReservationPeople } from "./reservation-people";

export interface TableGuest {
  readonly id: number;
  readonly email: string;
  readonly needsOwnPin: boolean;
}

export interface TablePeople {
  readonly contactAttends: boolean;
  readonly guests: readonly TableGuest[];
}

export const tableHeadcount = (people: TablePeople) =>
  Number(people.contactAttends) + people.guests.length;

// Only a checkout restart has a saved recipient list. A fresh booking,
// including Book again, always asks for each guest's email first.
export const tablePeople = (
  seats: number,
  saved?: ReservationPeople
): TablePeople => {
  const contactAttends = saved?.contactAttends ?? true;
  const emails = saved?.invitees ?? [];
  return {
    contactAttends,
    guests: Array.from(
      { length: Math.max(emails.length, seats - Number(contactAttends)) },
      (_, id) => ({
        id,
        email: emails[id] ?? "",
        needsOwnPin: saved === undefined || id < emails.length,
      })
    ),
  };
};

const address = (email: string) => email.trim().toLocaleLowerCase("en-US");

export const tableInvitations = (
  people: TablePeople,
  contactEmail?: string
) => {
  const invitees: string[] = [];
  const seen = new Set(contactEmail ? [address(contactEmail)] : []);
  const errors = new Map<number, "invalid" | "duplicate">();
  let unemailed = 0;
  for (const guest of people.guests) {
    if (!guest.needsOwnPin) {
      unemailed++;
      continue;
    }
    const email = address(guest.email);
    if (!isEmailAddress(guest.email.trim())) errors.set(guest.id, "invalid");
    else if (seen.has(email)) errors.set(guest.id, "duplicate");
    else {
      seen.add(email);
      invitees.push(email);
    }
  }
  return {
    errors,
    unemailed,
    recipients: { contactAttends: people.contactAttends, invitees },
    valid: errors.size === 0 && (people.contactAttends || invitees.length > 0),
  };
};
