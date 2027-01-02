"use client";

import type { AdministrationReservationPaymentFactsType } from "@deskohub/workspace-admin-api";
import type { ReactNode } from "react";
import type { Locale } from "@/features/i18n";
import { formatMoney } from "@/shared/money/money";
import { AdministrationFact } from "./detail-components";
import { m } from "./i18n";
import { AdministrationAlert } from "./notice";
import type { ReservationChangeSubject } from "./reservation-change-subject";

/** What the operator reads before confirming a cancellation or restoration. */
export function ReservationChangeFacts({
  locale,
  subject: { customer, paymentFacts, product, when },
}: {
  readonly locale: Locale;
  readonly subject: ReservationChangeSubject;
}) {
  const unavailable = paymentFacts?.funding === "unavailable";
  return (
    <div className="my-5 space-y-3">
      <dl className="grid gap-3 rounded-xl border border-navy-blue/10 bg-navy-blue/[0.025] p-4 text-sm wrap-anywhere sm:grid-cols-2">
        <AdministrationFact
          label={m.administrationReservationDetailCustomer({}, { locale })}
          value={customer}
        />
        <AdministrationFact
          label={m.administrationReservationDetailProduct({}, { locale })}
          value={product}
        />
        <AdministrationFact
          label={m.administrationReservationChangeWhen({}, { locale })}
          value={when}
        />
        {paymentFacts && !unavailable && (
          <ReservationPaymentFacts facts={paymentFacts} locale={locale} />
        )}
      </dl>
      {unavailable && (
        <AdministrationAlert className="wrap-anywhere" status="warning">
          {m.administrationReservationChangePaymentUnavailable({}, { locale })}
        </AdministrationAlert>
      )}
    </div>
  );
}

function ReservationPaymentFacts({
  facts: { amounts, funding, passEntry },
  locale,
}: {
  readonly facts: AdministrationReservationPaymentFactsType;
  readonly locale: Locale;
}) {
  const fact = (
    label: typeof m.administrationReservationChangePaid,
    value: ReactNode
  ) => <AdministrationFact label={label({}, { locale })} value={value} />;
  const total = (field: keyof (typeof amounts)[number]) => {
    const some = amounts.filter((amount) => amount[field].value > 0);
    return {
      any: some.length > 0,
      // Each currency on its own: a transfer may come in another one.
      text: (some.length > 0 ? some : amounts.slice(0, 1))
        .map((amount) => formatMoney(amount[field], locale))
        .join(" + "),
    };
  };
  const returned = total("returned");
  const dropped = total("dropped");
  const toReturn = total("toReturn");
  return (
    <>
      {funding !== "paid" &&
        funding !== "unavailable" &&
        fact(
          m.administrationReservationDetailPayment,
          {
            free: m.administrationReservationChangeFree,
            pass: m.administrationReservationChangePass,
            unpaid: m.administrationReservationChangeUnpaid,
          }[funding]({}, { locale })
        )}
      {amounts.length > 0 && (
        <>
          {fact(m.administrationReservationChangePaid, total("paid").text)}
          {returned.any &&
            fact(m.administrationReservationChangeReturned, returned.text)}
          {dropped.any &&
            fact(m.administrationReservationChangeDropped, dropped.text)}
          {(!dropped.any || toReturn.any) &&
            fact(m.administrationReservationChangeToReturn, toReturn.text)}
        </>
      )}
      {passEntry &&
        fact(
          m.administrationReservationChangeEntry,
          {
            returned: m.administrationReservationChangeEntryReturned,
            kept: m.administrationReservationChangeEntryKept,
            taken_again: m.administrationReservationChangeEntryTakenAgain,
            staff_decides: m.administrationReservationChangeEntryStaffDecides,
          }[passEntry]({}, { locale })
        )}
    </>
  );
}
