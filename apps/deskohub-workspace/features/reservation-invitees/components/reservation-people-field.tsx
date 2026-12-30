"use client";

import { Result } from "effect";
import { Mail, Plus, UserRound } from "lucide-react";
import { type KeyboardEvent, type Ref, useId, useState } from "react";
import { type Locale, m } from "@/features/i18n";
import {
  canAddReservationPerson,
  getReservationPeopleSeats,
  type ReservationPeople,
} from "@/features/reservation-invitees/reservation-people";
import { Button } from "@/shared/components/ui/button";
import { Input } from "@/shared/components/ui/input";
import { UnstyledButton } from "@/shared/components/ui/unstyled-button";
import {
  addReservationInvitee,
  canRemoveReservationPerson,
  type ReservationInviteeAdditionRejection,
  removeReservationContact,
  removeReservationInvitee,
  restoreReservationContact,
} from "./reservation-people-editing";
import {
  breakEmail,
  getInitials,
  ReservationPersonRow,
} from "./reservation-person-row";

/** The reservation's contact as the form knows them so far. */
type ReservationPeopleContact = {
  readonly name: string;
  readonly email: string;
};

type ReservationPeopleFieldProps = {
  readonly people: ReservationPeople;
  readonly onChange: (people: ReservationPeople) => void;
  /** The contact once the form knows their email, for the "You" row and the contact check. */
  readonly contact?: ReservationPeopleContact;
  /** A list-level problem the form reports, such as an over-full office. */
  readonly error?: string;
  /** Receives the address input, which the form focuses on a people error. */
  readonly inputRef?: Ref<HTMLInputElement>;
  readonly labelId: string;
  readonly locale: Locale;
  readonly seatCapacity: number;
  readonly showNote?: boolean;
};

/**
 * Who is coming to an Office or Team Table: the contact's "You" row while they
 * attend, the people added by email address, and the address input. Each
 * person takes one seat, up to the office's `seatCapacity`.
 */
export function ReservationPeopleField({
  people,
  onChange,
  contact,
  error,
  inputRef,
  labelId,
  locale,
  seatCapacity,
  showNote = true,
}: ReservationPeopleFieldProps) {
  const [candidate, setCandidate] = useState("");
  const [rejection, setRejection] =
    useState<ReservationInviteeAdditionRejection>();
  const inputId = useId();
  const errorId = useId();
  const contactEmail = contact?.email.trim().toLowerCase() || undefined;
  const removable = canRemoveReservationPerson(people);
  const hasRoom = canAddReservationPerson(people, seatCapacity);
  const replacesAttendee =
    seatCapacity === 1 && getReservationPeopleSeats(people) === 1;

  const add = () => {
    const added = addReservationInvitee(
      replacesAttendee ? { contactAttends: false, invitees: [] } : people,
      candidate,
      { seatCapacity, contactEmail }
    );
    if (Result.isFailure(added)) {
      setRejection(added.failure);
      return;
    }
    setRejection(undefined);
    setCandidate("");
    onChange(added.success);
  };
  const addOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    // Enter adds the address instead of submitting the whole booking form.
    event.preventDefault();
    add();
  };
  const rejectionMessage =
    rejection &&
    {
      invalid: m.officePeopleInvalidEmail({}, { locale }),
      duplicate: m.officePeopleDuplicateEmail({}, { locale }),
      contact: m.officePeopleContactEmail({}, { locale }),
      full: m.officePeopleFull({ maximum: seatCapacity }, { locale }),
    }[rejection];

  return (
    <div className="flex flex-col gap-2" data-office-people="">
      <div className="flex items-baseline justify-between gap-3">
        <span
          className="text-sm font-semibold uppercase tracking-[0.14em] text-navy-blue/72 after:content-['_*']"
          id={labelId}
        >
          {m.officePeopleLabel({}, { locale })}
        </span>
        <span
          className="text-sm font-semibold tabular-nums text-navy-blue/72"
          data-office-people-count=""
        >
          {m.officePeopleCount(
            { count: getReservationPeopleSeats(people), maximum: seatCapacity },
            { locale }
          )}
        </span>
      </div>

      <div className="overflow-hidden rounded-tile border border-navy-blue/10 bg-white">
        <ul aria-labelledby={labelId} className="divide-y divide-navy-blue/10">
          {people.contactAttends && (
            <ReservationPersonRow
              avatar={
                contact?.name ? (
                  getInitials(contact.name)
                ) : (
                  <UserRound aria-hidden="true" className="size-5" />
                )
              }
              contactRow
              removeLabel={m.officePeopleRemoveYourself({}, { locale })}
              onRemove={
                removable
                  ? () => onChange(removeReservationContact(people))
                  : undefined
              }
              tag={contactEmail ? m.officePeopleYou({}, { locale }) : undefined}
            >
              <span className="block font-semibold text-navy-blue">
                {contactEmail && contact?.name
                  ? contact.name
                  : m.officePeopleYou({}, { locale })}
              </span>
              <span className="block text-sm text-navy-blue/70">
                {contactEmail
                  ? breakEmail(contactEmail)
                  : m.officePeopleContactEmailLater({}, { locale })}
              </span>
            </ReservationPersonRow>
          )}
          {people.invitees.map((invitee) => {
            const isContact = invitee === contactEmail;
            return (
              <ReservationPersonRow
                avatar={invitee.charAt(0).toUpperCase()}
                key={invitee}
                onRemove={
                  removable
                    ? () => onChange(removeReservationInvitee(people, invitee))
                    : undefined
                }
                removeLabel={m.officePeopleRemove(
                  { email: invitee },
                  { locale }
                )}
              >
                <span className="block text-navy-blue">
                  {breakEmail(invitee)}
                </span>
                {isContact && (
                  <span
                    className="mt-1 block text-sm font-medium text-burned-orange-ink"
                    data-office-person-error=""
                  >
                    {m.officePeopleContactEmail({}, { locale })}
                  </span>
                )}
              </ReservationPersonRow>
            );
          })}
        </ul>

        <div className="border-t border-navy-blue/10 p-4 sm:px-6">
          {hasRoom || replacesAttendee ? (
            <>
              <div className="flex items-center gap-3">
                <label className="sr-only" htmlFor={inputId}>
                  {m.officePeopleEmailLabel({}, { locale })}
                </label>
                <Input
                  aria-describedby={rejectionMessage ? errorId : undefined}
                  aria-invalid={rejectionMessage ? true : undefined}
                  autoComplete="off"
                  className="min-w-0 flex-1"
                  data-office-invitee-email=""
                  id={inputId}
                  inputMode="email"
                  onChange={(event) => {
                    setCandidate(event.target.value);
                    setRejection(undefined);
                  }}
                  onKeyDown={addOnEnter}
                  placeholder={m.officePeopleEmailLabel({}, { locale })}
                  ref={inputRef}
                  type="email"
                  value={candidate}
                  variant={rejectionMessage ? "error" : "default"}
                />
                <Button
                  caps
                  className="shrink-0"
                  data-office-invitee-add=""
                  onClick={add}
                  shape="pill"
                  size={replacesAttendee ? "md" : "lg"}
                  type="button"
                  variant="secondary"
                >
                  {!replacesAttendee && (
                    <Plus aria-hidden="true" className="size-4" />
                  )}
                  {replacesAttendee
                    ? m.officePeopleReplace({}, { locale })
                    : m.officePeopleAdd({}, { locale })}
                </Button>
              </div>
              <p
                className="mt-2 text-sm font-medium text-burned-orange-ink empty:hidden"
                id={errorId}
                role="alert"
              >
                {rejectionMessage}
              </p>
            </>
          ) : (
            <p className="text-navy-blue/72" data-office-people-full="">
              {m.officePeopleFull({ maximum: seatCapacity }, { locale })}
            </p>
          )}
          {!people.contactAttends && (hasRoom || replacesAttendee) && (
            <UnstyledButton
              className="group mt-3"
              onClick={() => {
                document.getElementById(inputId)?.focus();
                setCandidate("");
                setRejection(undefined);
                onChange(
                  replacesAttendee
                    ? { contactAttends: true, invitees: [] }
                    : restoreReservationContact(people)
                );
              }}
            >
              <span className="inline-flex items-center gap-2 font-semibold text-burned-orange-ink group-hover:underline">
                {!replacesAttendee && (
                  <Plus aria-hidden="true" className="size-4" />
                )}
                {replacesAttendee
                  ? m.officePeopleSwitchToYourself({}, { locale })
                  : m.officePeopleAddYourself({}, { locale })}
              </span>
            </UnstyledButton>
          )}
        </div>
      </div>

      {error && (
        <p className="text-sm font-medium text-burned-orange-ink" role="alert">
          {error}
        </p>
      )}
      {showNote && (
        <p className="flex items-start gap-2 text-navy-blue/72">
          <Mail aria-hidden="true" className="mt-1 size-4 shrink-0" />
          {m.officePeopleNote({}, { locale })}
        </p>
      )}
    </div>
  );
}
