"use client";

import type { NexiPaymentCircuit } from "@deskohub/nexi";
import { CreditCard } from "lucide-react";
import type { ReactNode } from "react";
import type { SavedCardView } from "@/features/account/contracts";
import { type Locale, m } from "@/features/i18n";
import { cn } from "@/shared/utils";

const cardBrandBadges = new Map<
  string,
  { readonly className: string; readonly content: ReactNode }
>(
  Object.entries({
    AMEX: {
      className:
        "border-nexi/20 bg-nexi/10 font-extrabold tracking-tight text-nexi",
      content: <span className="text-account-2xs @xl:text-xs">AMEX</span>,
    },
    APPLE_PAY: {
      className:
        "border-navy-blue/20 bg-navy-blue font-semibold tracking-tight text-white",
      content: <span className="text-account-2xs @xl:text-xs">Pay</span>,
    },
    BANCOMAT_PAY: {
      className:
        "border-navy-blue/15 bg-surface-mist font-bold tracking-tight text-navy-blue",
      content: <span className="text-account-2xs @xl:text-xs">BPAY</span>,
    },
    DINERS: {
      className:
        "border-navy-blue/15 bg-surface-mist font-bold tracking-tight text-navy-blue",
      content: <span className="text-account-2xs @xl:text-xs">DC</span>,
    },
    GOOGLE_PAY: {
      className:
        "border-line bg-white font-semibold tracking-tight text-navy-blue",
      content: <span className="text-account-2xs @xl:text-xs">GPay</span>,
    },
    MAESTRO: {
      className: "border-line bg-white",
      content: (
        <svg
          aria-hidden="true"
          className="h-4 w-6 @xl:h-5 @xl:w-7"
          viewBox="0 0 28 18"
        >
          <circle className="fill-burned-orange" cx="10.5" cy="9" r="6.5" />
          <circle
            className="fill-navy-blue opacity-85"
            cx="17.5"
            cy="9"
            r="6.5"
          />
        </svg>
      ),
    },
    MC: {
      className: "border-line bg-white",
      content: (
        <svg
          aria-hidden="true"
          className="h-4 w-6 @xl:h-5 @xl:w-7"
          viewBox="0 0 28 18"
        >
          <circle className="fill-burned-orange" cx="10.5" cy="9" r="6.5" />
          <circle
            className="fill-sunset-yellow opacity-90"
            cx="17.5"
            cy="9"
            r="6.5"
          />
        </svg>
      ),
    },
    VISA: {
      className:
        "border-navy-blue/15 bg-navy-blue/6 font-extrabold italic tracking-tight text-navy-blue",
      content: <span className="text-account-2xs @xl:text-xs">VISA</span>,
    },
  } satisfies Record<
    NexiPaymentCircuit,
    { readonly className: string; readonly content: ReactNode }
  >)
);

/** A compact, decorative mark for a saved card's payment circuit. */
export function SavedCardBrandBadge({
  circuit,
}: {
  readonly circuit?: string;
}) {
  const badge = circuit ? cardBrandBadges.get(circuit) : undefined;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex h-7 w-10 shrink-0 select-none items-center justify-center rounded-lg border @xl:h-8 @xl:w-12",
        badge?.className ?? "border-line-soft bg-surface-sand text-navy-blue/75"
      )}
    >
      {badge?.content ?? <CreditCard className="size-4" />}
    </span>
  );
}

const circuitNames = new Map(
  Object.entries({
    AMEX: "American Express",
    APPLE_PAY: "Apple Pay",
    BANCOMAT_PAY: "Bancomat Pay",
    DINERS: "Diners Club",
    GOOGLE_PAY: "Google Pay",
    MAESTRO: "Maestro",
    MC: "Mastercard",
    VISA: "Visa",
  } satisfies Record<NexiPaymentCircuit, string>)
);

export const savedCardCircuitName = (circuit: string) =>
  circuitNames.get(circuit) ?? circuit;

/** A localized card description suitable for visible and accessible labels. */
export const savedCardLabel = (card: SavedCardView, locale: Locale) =>
  card.circuit && card.suffix
    ? m.accountSavedCardDisplayWithSuffix(
        {
          circuit: savedCardCircuitName(card.circuit),
          suffix: card.suffix,
        },
        { locale }
      )
    : m.accountSavedCardDisplayWithoutSuffix({}, { locale });
