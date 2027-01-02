"use client";

import type { AdministrationReservationPaymentFactsType } from "@deskohub/workspace-admin-api";
import type { ReactNode } from "react";
import type { Locale } from "@/features/i18n";
import { formatMoney } from "@/shared/money/money";
import { AdministrationFact } from "./detail-components";
import { m } from "./i18n";

/** Whose reservation a cancellation or restoration is about, and its money. */
export type ReservationChangeSubject = {
  /** Worded on the server, whose dates the browser may space differently. */
  readonly customer: string;
  readonly product: string;
  readonly when: string;
  /** Null from a backend that predates them. */
  readonly paymentFacts: AdministrationReservationPaymentFactsType | null;
};

/** What the operator reads before confirming a cancellation or restoration. */
export function ReservationChangeFacts({
  locale,
  subject: { customer, paymentFacts, product, when },
}: {
  readonly locale: Locale;
  readonly subject: ReservationChangeSubject;
}) {
  return (
    <dl className="my-5 grid gap-3 rounded-xl border border-navy-blue/10 bg-navy-blue/[0.025] p-4 text-sm wrap-anywhere sm:grid-cols-2">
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
      {paymentFacts && (
        <ReservationPaymentFacts facts={paymentFacts} locale={locale} />
      )}
    </dl>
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
  const cancelled = amounts !== null && amounts.dropped.value > 0;
  return (
    <>
      {funding !== "paid" &&
        fact(
          m.administrationReservationDetailPayment,
          {
            free: m.administrationReservationChangeFree,
            pass: m.administrationReservationChangePass,
            unpaid: m.administrationReservationChangeUnpaid,
          }[funding]({}, { locale })
        )}
      {amounts && (
        <>
          {fact(
            m.administrationReservationChangePaid,
            formatMoney(amounts.paid, locale)
          )}
          {amounts.returned.value > 0 &&
            fact(
              m.administrationReservationChangeReturned,
              formatMoney(amounts.returned, locale)
            )}
          {cancelled &&
            fact(
              m.administrationReservationChangeDropped,
              formatMoney(amounts.dropped, locale)
            )}
          {(!cancelled || amounts.toReturn.value > 0) &&
            fact(
              m.administrationReservationChangeToReturn,
              formatMoney(amounts.toReturn, locale)
            )}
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
