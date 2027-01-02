"use client";

import { tableMinimumSeats } from "@deskohub/workspace-domain/features/reservation/table-reservation-product";
import { Plus, UserRound, X } from "lucide-react";
import { useId, useRef } from "react";
import { type Locale, m } from "@/features/i18n";
import {
  breakEmail,
  getInitials,
  ReservationPersonRow,
} from "@/features/reservation-invitees/components/reservation-person-row";
import { Button } from "@/shared/components/ui/button";
import { Checkbox } from "@/shared/components/ui/checkbox";
import { Input } from "@/shared/components/ui/input";
import {
  getTableBookingPeopleSeats,
  type TableBookingPeople,
} from "../table-booking-form-values";

type TablePeopleContact = {
  readonly name: string;
  readonly email: string;
};

type TablePeopleFieldProps = {
  readonly people: TableBookingPeople;
  readonly onChange: (people: TableBookingPeople) => void;
  readonly contact?: TablePeopleContact;
  readonly error?: string;
  readonly visitorErrors: readonly (string | undefined)[];
  readonly labelId: string;
  readonly locale: Locale;
  readonly seatCapacity: number;
};

/**
 * Who is coming to a Team Table: the booker's "You" row plus each extra
 * visitor. Each extra visitor defaults to an email input (required while
 * unchecked) and has a checkbox to opt out when the booker will let them in.
 */
export function TablePeopleField({
  people,
  onChange,
  contact,
  error,
  visitorErrors,
  labelId,
  locale,
  seatCapacity,
}: TablePeopleFieldProps) {
  const baseId = useId();
  const nextVisitorIdRef = useRef(people.visitors.length + 1);
  const contactEmail = contact?.email.trim().toLowerCase() || undefined;
  const seats = getTableBookingPeopleSeats(people);
  const canRemove = seats > tableMinimumSeats;
  const canAdd = seats < seatCapacity;

  const updateVisitor = (
    index: number,
    patch: Partial<TableBookingPeople["visitors"][number]>
  ) => {
    onChange({
      ...people,
      visitors: people.visitors.map((visitor, currentIndex) =>
        currentIndex === index ? { ...visitor, ...patch } : visitor
      ),
    });
  };

  const removeVisitor = (index: number) => {
    if (!canRemove) return;
    onChange({
      ...people,
      visitors: people.visitors.filter(
        (_, currentIndex) => currentIndex !== index
      ),
    });
  };

  const addVisitor = () => {
    if (!canAdd) return;
    const id = `visitor-${nextVisitorIdRef.current}`;
    nextVisitorIdRef.current += 1;
    onChange({
      ...people,
      visitors: [...people.visitors, { id, email: "", needsOwnPin: true }],
    });
  };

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
            { count: seats, maximum: seatCapacity },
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

          {people.visitors.map((visitor, index) => {
            const guestNumber = index + 1;
            const guestLabel = m.reservationTableGuestLabel(
              { number: guestNumber },
              { locale }
            );
            const emailInputId = `${baseId}-visitor-email-${index}`;
            const checkboxId = `${baseId}-visitor-needs-pin-${index}`;
            const emailErrorId = `${baseId}-visitor-error-${index}`;
            const visitorError = !visitor.needsOwnPin
              ? undefined
              : visitorErrors[index];
            const avatarText =
              visitor.needsOwnPin && visitor.email.trim().length > 0
                ? visitor.email.trim().charAt(0).toUpperCase()
                : String(guestNumber + Number(people.contactAttends));

            return (
              <li
                className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-3 sm:gap-x-4 sm:px-6 sm:py-4"
                data-table-visitor-row={index}
                key={visitor.id}
              >
                <span
                  aria-hidden="true"
                  className="grid size-11 place-items-center rounded-full bg-navy-blue/6 text-base font-semibold text-navy-blue"
                >
                  {avatarText}
                </span>

                <span className="min-w-0 font-medium text-navy-blue">
                  {guestLabel}
                </span>
                <label
                  className="col-span-full mt-2.5 flex cursor-pointer items-center gap-2.5 text-sm text-navy-blue select-none sm:col-start-2 sm:col-end-3"
                  htmlFor={checkboxId}
                >
                  <Checkbox
                    checked={visitor.needsOwnPin}
                    data-table-visitor-needs-pin={index}
                    id={checkboxId}
                    onCheckedChange={(checked) =>
                      updateVisitor(index, {
                        needsOwnPin: checked === true,
                      })
                    }
                  />
                  <span>{m.reservationTableNeedsPin({}, { locale })}</span>
                </label>

                {visitor.needsOwnPin && (
                  <div className="col-span-full mt-2.5 min-w-0 sm:col-start-2 sm:col-end-3">
                    <label className="sr-only" htmlFor={emailInputId}>
                      {`${guestLabel} — ${m.officePeopleEmailLabel({}, { locale })}`}
                    </label>
                    <Input
                      aria-describedby={visitorError ? emailErrorId : undefined}
                      aria-invalid={visitorError ? true : undefined}
                      autoComplete="off"
                      className="w-full"
                      data-table-visitor-email={index}
                      id={emailInputId}
                      inputMode="email"
                      onChange={(event) =>
                        updateVisitor(index, {
                          email: event.target.value,
                        })
                      }
                      placeholder={m.officePeopleEmailLabel({}, { locale })}
                      required
                      value={visitor.email}
                    />
                  </div>
                )}

                <p
                  className="col-span-full mt-2.5 text-sm font-medium text-burned-orange-ink empty:m-0 sm:col-start-2 sm:col-end-3"
                  data-table-visitor-error={index}
                  id={emailErrorId}
                  role="alert"
                >
                  {visitorError}
                </p>

                <Button
                  aria-label={m.reservationTableRemoveGuest(
                    { number: guestNumber },
                    { locale }
                  )}
                  className="col-start-3 row-start-1"
                  disabled={!canRemove}
                  onClick={() => removeVisitor(index)}
                  size="icon"
                  type="button"
                  variant="ghost"
                >
                  <X aria-hidden="true" className="size-5" />
                </Button>
              </li>
            );
          })}
        </ul>

        <div className="border-t border-navy-blue/10 p-4 sm:px-6">
          {canAdd ? (
            <Button
              data-table-add-person=""
              onClick={addVisitor}
              type="button"
              variant="secondary"
            >
              <Plus aria-hidden="true" className="size-4" />
              {m.reservationTableAddPerson({}, { locale })}
            </Button>
          ) : (
            <p className="text-sm text-navy-blue/72">
              {m.officePeopleFull({ maximum: seatCapacity }, { locale })}
            </p>
          )}
        </div>
      </div>

      <p
        className="text-sm font-medium text-burned-orange-ink empty:m-0"
        role="alert"
      >
        {error}
      </p>
    </div>
  );
}
