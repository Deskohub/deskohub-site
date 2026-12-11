import type { ReactNode } from "react";
import { useId } from "react";
import { AccountSectionPanel } from "@/features/account/components/shell/account-section-panel";
import { type Locale, m } from "@/features/i18n";

/*
 * THESIS: Billing shows the account's real payment methods and its own
 * billing details, never placeholder payment data.
 * OWN-WORLD: Sculpin, navy, slate, and white surfaces extend the account shell
 * with compact controls and quiet empty states.
 * STORY: Visitors manage their saved payment cards, then continue into their
 * own billing details.
 * FIRST VIEWPORT: One padded billing card places title, payment methods,
 * billing details, and the caller-owned footer in one stack. Invoice history
 * is its own panel beside this one (`invoice-history.tsx`).
 * FORM: This shell never owns form markup, fields, values, or persistence; the caller owns them.
 */

export interface BillingScreenProps {
  readonly locale: Locale;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
  /**
   * The saved payment methods section (`saved-payment-cards.tsx`), rendered
   * by the account page so the cards stream in apart from it; none for an
   * account without them.
   */
  readonly paymentMethods?: ReactNode;
}

export function BillingScreen({
  children,
  footer,
  locale,
  paymentMethods,
}: BillingScreenProps) {
  const instanceId = useId();
  const titleId = `${instanceId}-billing-title`;
  const billingDetailsTitleId = `${instanceId}-billing-details-title`;

  return (
    <AccountSectionPanel
      className="min-w-0"
      footer={footer}
      title={m.accountSectionBilling({}, { locale })}
      titleId={titleId}
    >
      {paymentMethods && (
        <>
          {paymentMethods}
          <hr className="my-7 h-px border-0 bg-line-soft" />
        </>
      )}

      <section aria-labelledby={billingDetailsTitleId} className="min-w-0">
        <h3
          id={billingDetailsTitleId}
          className="min-w-0 break-words text-lg font-semibold text-ink"
        >
          {m.accountBillingDetailsTitle({}, { locale })}
        </h3>
        <div className="mt-6 min-w-0">{children}</div>
      </section>
    </AccountSectionPanel>
  );
}
