"use client";

import Link from "next/link";
import { type ReactNode, useState } from "react";
import type { SavedCardView } from "@/features/account/contracts";
import type {
  CheckoutSummaryChangedKeys,
  CheckoutSummary as CheckoutSummaryData,
} from "@/features/checkout/checkout-summary";
import { CheckoutBanner } from "@/features/checkout/components/checkout-banner";
import { CheckoutDiscountCountdownBanner } from "@/features/checkout/components/checkout-discount-countdown-banner";
import { CheckoutSummary } from "@/features/checkout/components/checkout-summary";
import { type Locale, m } from "@/features/i18n";
import { EntryPackBookingNotice } from "@/features/passes/components/entry-pack-booking-notice";
import { getCoworkReservationPath } from "@/features/reservation/routes";
import {
  type ReservationCheckoutPeople,
  ReservationCheckoutPeopleReview,
} from "@/features/reservation-invitees/components/reservation-checkout-people";
import { PageForm } from "@/shared/components/page-form";
import { Button } from "@/shared/components/ui/button";
import {
  CheckoutPayCard,
  CheckoutPayConsent,
  CheckoutPayMethodButtons,
  CheckoutPayProviderHandoff,
  CheckoutPaySavedCardChoices,
  CheckoutPaySubmitButton,
  savedCardChoiceName,
} from "./checkout-pay-page-card";
import {
  type ShownDocuments,
  type StartCheckoutPaymentAction,
  useCheckoutPaySubmission,
} from "./use-checkout-pay-submission";

type CheckoutPayPageProps = {
  readonly changedKeys?: CheckoutSummaryChangedKeys;
  readonly discountCodeForm?: ReactNode;
  /** The terms and operating rules versions the customer accepts here. */
  readonly documents: ShownDocuments;
  readonly earlyPerformanceRequestRequired?: boolean;
  readonly freshPayUrl?: string;
  readonly locale: Locale;
  /** An office order's first day, which its order line names. */
  readonly officeStartDateLabel?: string;
  readonly payStateToken?: string;
  /** The order's status page, where a payment already in progress shows. */
  readonly paymentStatusUrl?: string;
  /** Cards the signed-in owner may use for this reservation. */
  readonly savedCards?: readonly SavedCardView[];
  /** Who is coming to an office order with a people list. */
  readonly people?: ReservationCheckoutPeople;
  readonly startPaymentAction?: StartCheckoutPaymentAction;
  readonly summary: CheckoutSummaryData;
  readonly usesEntryPack?: boolean;
  readonly variant: "pay" | "retry" | "pricingChanged";
  readonly retryOutcome?: "cancelled" | "failed";
};

export function CheckoutPayPage({
  changedKeys,
  discountCodeForm,
  documents,
  earlyPerformanceRequestRequired = true,
  freshPayUrl,
  locale,
  officeStartDateLabel,
  payStateToken,
  paymentStatusUrl,
  people,
  retryOutcome,
  savedCards,
  startPaymentAction,
  summary,
  usesEntryPack = false,
  variant,
}: CheckoutPayPageProps) {
  const [selectedSavedCardId, setSelectedSavedCardId] = useState<string>();
  const providerTotal = summary.total.value > 0 ? summary.total : undefined;
  const payableSavedCards =
    variant !== "pricingChanged" && providerTotal ? savedCards : undefined;
  const activeSavedCardId = payableSavedCards?.some(
    (card) => card.contractId === selectedSavedCardId
  )
    ? selectedSavedCardId
    : undefined;
  const dualPaymentTotal =
    startPaymentAction &&
    !usesEntryPack &&
    payStateToken &&
    variant === "pay" &&
    providerTotal?.currency === "CZK"
      ? providerTotal
      : undefined;
  const {
    errorMessage,
    isSubmitPending,
    legalConsent,
    pendingMethod,
    setLegalConsent,
    submit,
  } = useCheckoutPaySubmission({
    documents,
    earlyPerformanceRequestRequired,
    locale,
    payStateToken,
    paymentStatusUrl,
    savedCardId: activeSavedCardId,
    startPaymentAction: dualPaymentTotal ? startPaymentAction : undefined,
  });
  const isPricingChanged = variant === "pricingChanged";
  const title = {
    pay:
      usesEntryPack && providerTotal
        ? m.coworkEntryPackPayAddon({}, { locale })
        : m.checkoutPayTitle({}, { locale }),
    retry: m.checkoutPaymentRetryTitle({}, { locale }),
    pricingChanged: m.checkoutPayPricingChangedTitle({}, { locale }),
  }[variant];
  const lead = {
    pay: null,
    retry: m.checkoutPaymentRetryLead({}, { locale }),
    pricingChanged: m.checkoutPayPricingChangedLead({}, { locale }),
  }[variant];
  const actionVariant = (
    {
      pay: "pay",
      retry: "retry",
      pricingChanged: "pay",
    } as const
  )[variant];
  return (
    <CheckoutPayCard lead={lead} title={title}>
      <CheckoutPayNotices
        isPricingChanged={isPricingChanged}
        locale={locale}
        retryOutcome={retryOutcome}
      />

      <CheckoutDiscountCountdownBanner locale={locale} summary={summary} />

      {people ? (
        <div className="@container">
          <div className="grid items-start gap-3 @3xl:grid-cols-2">
            <CheckoutSummary
              changedKeys={changedKeys}
              locale={locale}
              officeStartDateLabel={officeStartDateLabel}
              summary={summary}
            />
            <ReservationCheckoutPeopleReview locale={locale} people={people} />
          </div>
        </div>
      ) : (
        <CheckoutSummary
          changedKeys={changedKeys}
          locale={locale}
          officeStartDateLabel={officeStartDateLabel}
          summary={summary}
          usesEntryPack={usesEntryPack}
        />
      )}

      {variant === "pay" && discountCodeForm}
      {usesEntryPack && <EntryPackBookingNotice locale={locale} />}

      {isPricingChanged ? (
        <CheckoutPayUpdatedPriceLink
          freshPayUrl={freshPayUrl}
          locale={locale}
        />
      ) : (
        <PageForm
          className="space-y-6"
          earlyFields={[savedCardChoiceName]}
          onEarlyEntries={(entries) => {
            const position = entries.get(savedCardChoiceName);
            const card = payableSavedCards?.find(
              (_card, index) => String(index) === position
            );
            if (card) setSelectedSavedCardId(card.contractId);
          }}
          onSubmit={(event) => {
            event.preventDefault();
            const method =
              dualPaymentTotal &&
              event.nativeEvent.submitter?.getAttribute("value") === "qr"
                ? "qr"
                : "card";
            submit(method);
          }}
        >
          {payableSavedCards && payableSavedCards.length > 0 && (
            <CheckoutPaySavedCardChoices
              cards={payableSavedCards}
              disabled={isSubmitPending}
              locale={locale}
              onChange={setSelectedSavedCardId}
              selectedCardId={activeSavedCardId}
            />
          )}
          <CheckoutPayConsent
            checked={legalConsent}
            id="checkout-pay-legal-consent"
            locale={locale}
            onCheckedChange={setLegalConsent}
            showEarlyPerformanceRequest={earlyPerformanceRequestRequired}
            variant={actionVariant}
          />

          {dualPaymentTotal ? (
            <CheckoutPayMethodButtons
              disabled={!legalConsent || isSubmitPending}
              locale={locale}
              pendingMethod={pendingMethod}
              total={dualPaymentTotal}
            />
          ) : (
            <>
              <CheckoutPaySubmitButton
                disabled={!legalConsent || isSubmitPending}
                freeOrderLabel={
                  usesEntryPack
                    ? m.coworkEntryPackBookWithEntry({}, { locale })
                    : undefined
                }
                locale={locale}
                pending={isSubmitPending}
                total={providerTotal}
                variant={actionVariant}
              />
              {!!providerTotal && (
                <CheckoutPayProviderHandoff locale={locale} />
              )}
            </>
          )}
        </PageForm>
      )}

      {!!errorMessage && (
        <CheckoutBanner role="alert">{errorMessage}</CheckoutBanner>
      )}
    </CheckoutPayCard>
  );
}

/** Why the customer is back on the Pay page, when they are. */
function CheckoutPayNotices({
  isPricingChanged,
  locale,
  retryOutcome,
}: {
  readonly isPricingChanged: boolean;
  readonly locale: Locale;
  readonly retryOutcome: CheckoutPayPageProps["retryOutcome"];
}) {
  return (
    <>
      {!!retryOutcome && (
        <CheckoutBanner>
          {
            {
              cancelled: m.checkoutPaymentRetryCancelledBanner({}, { locale }),
              failed: m.checkoutPaymentRetryFailedBanner({}, { locale }),
            }[retryOutcome]
          }
        </CheckoutBanner>
      )}

      {isPricingChanged && (
        <CheckoutBanner>
          {m.checkoutPayPricingChangedBanner({}, { locale })}
        </CheckoutBanner>
      )}
    </>
  );
}

function CheckoutPayUpdatedPriceLink({
  freshPayUrl,
  locale,
}: {
  readonly freshPayUrl: string | undefined;
  readonly locale: Locale;
}) {
  return (
    <Button asChild size="xl" caps fullWidth>
      <Link
        href={freshPayUrl ?? getCoworkReservationPath(locale)}
        prefetch={false}
      >
        {m.checkoutPayReviewUpdatedPriceButton({}, { locale })}
      </Link>
    </Button>
  );
}
