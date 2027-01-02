import type { ListedPaymentSubmitDocument } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
import type { ReservationBillingSelection } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import Interpolate from "@doist/react-interpolate";
import { Predicate } from "effect";
import Link from "next/link";
import { type ReactNode, type Ref, useId, useState } from "react";
import { getAccountSectionPath } from "@/features/account/routes";
import type { PaymentAttemptId } from "@/features/checkout/checkout-identifiers";
import {
  CheckoutPayCard,
  CheckoutPayConsent,
  CheckoutPayProviderHandoff,
  CheckoutPaySubmitButton,
} from "@/features/checkout/components/checkout-pay-page-card";
import { openCheckoutPaymentWindow } from "@/features/checkout/components/checkout-payment-window";
import { CheckoutSummaryLine } from "@/features/checkout/components/checkout-summary-line";
import {
  CheckoutSummarySection,
  CheckoutSummarySections,
} from "@/features/checkout/components/checkout-summary-section";
import { type Locale, m } from "@/features/i18n";
import type { OrderId } from "@/features/order";
import { reservationStatusPath } from "@/features/reservation/routes";
import { useClientReady } from "@/shared/browser/use-client-ready";
import { PageForm } from "@/shared/components/page-form";
import { Button } from "@/shared/components/ui/button";
import { Checkbox } from "@/shared/components/ui/checkbox";
import { ChoiceCard } from "@/shared/components/ui/choice-card";
import { Input } from "@/shared/components/ui/input";
import { textLink } from "@/shared/components/ui/text-link";
import { formatMoney } from "@/shared/money/money";
import { formatCount } from "@/shared/utils/number";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";
import type { EntryPackCheckoutPrice } from "../entry-pack-checkout";
import type {
  payEntryPackCheckout,
  repriceEntryPackCheckout,
} from "../entry-pack-checkout-actions";
import { unlimitedPassDays } from "../pass-offer";
import { formatPassDate } from "../pass-offer.i18n";
import {
  averageMonthlyRenewalPrice,
  type UnlimitedAutoRenewalDisclosure,
} from "../unlimited-auto-renewal";

export type PassPurchasePayState = {
  readonly price: EntryPackCheckoutPrice;
  readonly autoRenew?: true;
  readonly disclosure: {
    readonly documents: readonly ListedPaymentSubmitDocument[];
    readonly earlyStartRequest?: string;
    readonly renewal?: UnlimitedAutoRenewalDisclosure;
  };
  readonly validFrom: string;
  readonly lastUsableDate: string;
  readonly billing: ReservationBillingSelection;
  readonly priorPaymentAttemptId?: PaymentAttemptId;
  readonly holderEmail?: string;
};

export type PassPurchasePaymentActions = {
  readonly repriceCheckout: typeof repriceEntryPackCheckout;
  readonly payCheckout: typeof payEntryPackCheckout;
};

export type PassPurchasePayProps = {
  readonly locale: Locale;
  readonly orderId: OrderId;
  readonly discountCodeEntryEnabled: boolean;
  readonly headingRef: Ref<HTMLHeadingElement>;
  readonly onExpire: () => void;
  readonly onRequestPayment: () => void;
};

const discountCodeFailures = {
  "not-checked": m.checkoutDiscountCodeNotChecked,
  unavailable: m.checkoutDiscountCodeUnavailable,
} as const;

export function PassPurchasePay({
  locale,
  orderId,
  state,
  discountCodeEntryEnabled,
  signInPath,
  orderLabel,
  product,
  orderDetail,
  returnExpiredQuoteToStatus,
  repriceCheckout,
  payCheckout,
  headingRef,
  onExpire,
  onRequestPayment,
  onSwitchToOneTime,
}: PassPurchasePayProps &
  PassPurchasePaymentActions & {
    readonly state: PassPurchasePayState;
    readonly signInPath: string;
    readonly orderLabel: string;
    readonly product: "entry-pack" | "unlimited";
    readonly orderDetail?: ReactNode;
    readonly returnExpiredQuoteToStatus?: boolean;
    readonly onSwitchToOneTime?: () => Promise<string | undefined>;
  }) {
  const isReady = useClientReady();
  const [price, setPrice] = useState(state.price);
  const [disclosure, setDisclosure] = useState(state.disclosure);
  const [checked, setChecked] = useState(false);
  const [earlyStartChecked, setEarlyStartChecked] = useState(false);
  const [renewalChecked, setRenewalChecked] = useState(false);
  const renewal = state.autoRenew ? disclosure.renewal : undefined;
  const earlyStartRequest =
    state.billing.purpose === "personal"
      ? disclosure.earlyStartRequest
      : undefined;
  const consentComplete =
    checked &&
    (!renewal || (renewalChecked && (!earlyStartRequest || earlyStartChecked)));
  const { appliedDiscountCode } = price;
  // A payment retry keeps its price, so its code can't be entered again.
  const unappliedDiscountCode = state.priorPaymentAttemptId
    ? undefined
    : state.price.unappliedDiscountCode;
  const [draft, setDraft] = useState(unappliedDiscountCode?.code ?? "");
  const [error, setError] = useState<string | undefined>(
    unappliedDiscountCode &&
      discountCodeFailures[unappliedDiscountCode.reason]({}, { locale })
  );
  const [expired, setExpired] = useState(false);
  const [switchingToOneTime, setSwitchingToOneTime] = useState(false);
  const quoteUnavailable = expired || (state.autoRenew === true && !renewal);
  const renewalRequiresPayment =
    state.autoRenew === true && price.total.value <= 0;
  const consentId = useId();
  const earlyStartConsentId = useId();
  const renewalConsentId = useId();
  const codeId = useId();
  const input = { locale, orderId };
  const showError = () => setError(m.actionFailedUnexpectedly({}, { locale }));
  const signIn = () => window.location.assign(signInPath);
  const goToStatus = () =>
    window.location.replace(`/${locale}${reservationStatusPath}/${orderId}`);
  const clearConsent = () => {
    setChecked(false);
    setEarlyStartChecked(false);
    setRenewalChecked(false);
  };

  function handlePurchaseFailure({
    reason,
    replacedByNewerPurchase,
    paymentPageUnavailable,
  }: {
    readonly reason: string;
    readonly replacedByNewerPurchase?: true;
    readonly paymentPageUnavailable?: true;
  }) {
    if (replacedByNewerPurchase) {
      setExpired(true);
      setError(m.unlimitedPassCheckoutReplaced({}, { locale }));
    } else if (paymentPageUnavailable) {
      setError(m.checkoutStatusOpenPaymentPageError({}, { locale }));
    } else if (
      reason === "billing-changed" ||
      reason === "payment-in-progress"
    ) {
      goToStatus();
    } else if (reason === "quote-expired") {
      if (returnExpiredQuoteToStatus) {
        goToStatus();
        return;
      }
      setExpired(true);
      setError(m.entryPackCheckoutQuoteExpired({}, { locale }));
    } else {
      showError();
    }
  }

  const reprice = useWorkspaceAction(repriceCheckout, {
    // A failed request reached no verdict on the code it carried.
    onError({ input: { submittedCode } }) {
      if (submittedCode === undefined) showError();
      else setError(discountCodeFailures["not-checked"]({}, { locale }));
    },
    onSuccess({ data }) {
      if (data.status === "ready") {
        setPrice(data.price);
        setDraft("");
        clearConsent();
      } else if (data.status === "pricing_changed") {
        setPrice(data.price);
        clearConsent();
        setError(m.checkoutPayPricingChangedLead({}, { locale }));
      } else if (data.status === "code_unavailable") {
        setError(discountCodeFailures.unavailable({}, { locale }));
      } else if (data.status === "signed_out") {
        signIn();
      } else if (data.status === "terms_changed") {
        setDisclosure(data.disclosure);
        clearConsent();
        setError(m.entryPackCheckoutTermsChanged({}, { locale }));
      } else if (data.status === "purchase_error") {
        handlePurchaseFailure(data);
      }
    },
  });
  const pay = useWorkspaceAction(payCheckout, {
    onError: showError,
    onSuccess({ data }) {
      if (data.status === "hosted") {
        if (openCheckoutPaymentWindow(data.redirectUrl, data.statusUrl))
          window.location.replace(data.statusUrl);
        else window.location.assign(data.redirectUrl);
      } else if (data.status === "paid" || data.status === "pending") {
        window.location.replace(data.statusUrl);
      } else if (data.status === "pricing_changed") {
        setPrice(data.price);
        clearConsent();
        setError(m.checkoutPayPricingChangedLead({}, { locale }));
      } else if (data.status === "signed_out") {
        signIn();
      } else if (data.status === "terms_changed") {
        setDisclosure(data.disclosure);
        clearConsent();
        setError(m.entryPackCheckoutTermsChanged({}, { locale }));
      } else if (data.status === "purchase_error") {
        handlePurchaseFailure(data);
      }
    },
  });
  const busy = reprice.isPending || pay.isPending || switchingToOneTime;
  const switchToOneTime = async () => {
    if (!onSwitchToOneTime || busy || quoteUnavailable) return;
    setError(undefined);
    setSwitchingToOneTime(true);
    try {
      const switchError = await onSwitchToOneTime();
      if (switchError) setError(switchError);
    } catch {
      showError();
    } finally {
      setSwitchingToOneTime(false);
    }
  };
  const updateCode = (code?: string) => {
    setError(undefined);
    reprice.execute({
      ...input,
      displayedPriceFingerprint: price.fingerprint,
      ...(code !== undefined && { submittedCode: code }),
    });
  };
  const submitPayment = () => {
    if (!consentComplete || busy || quoteUnavailable || renewalRequiresPayment)
      return;
    setError(undefined);
    onRequestPayment();
    pay.execute({
      ...input,
      accepted: checked,
      ...(product === "unlimited" && {
        unlimitedEarlyStartAccepted:
          Boolean(earlyStartRequest) && (!renewal || earlyStartChecked),
      }),
      ...(renewal &&
        renewalChecked && {
          renewalAuthorization: {
            amount: renewal.amount,
            nextRenewalOn: renewal.nextRenewalOn,
            termsHash: renewal.termsHash,
          },
        }),
      acceptedDocuments: disclosure.documents.map(({ key, hash }) => ({
        key,
        hash,
      })),
      billing: state.billing,
      displayedPriceFingerprint: price.fingerprint,
      ...(state.priorPaymentAttemptId && {
        priorPaymentAttemptId: state.priorPaymentAttemptId,
      }),
    });
  };

  return (
    <CheckoutPayCard
      headingRef={headingRef}
      title={m.checkoutPayTitle({}, { locale })}
    >
      <CheckoutSummarySections>
        <CheckoutSummarySection sectionKey="order" locale={locale}>
          <CheckoutSummaryLine
            label={orderLabel}
            amount={price.total}
            detail={
              <>
                <span className="block">
                  {formatPassDate(state.validFrom, locale)} –{" "}
                  {formatPassDate(state.lastUsableDate, locale)}
                </span>
                {orderDetail && <span className="block">{orderDetail}</span>}
                {state.holderEmail && (
                  <span className="block break-all">
                    {m.entryPackCheckoutOrderHolder(
                      { email: state.holderEmail },
                      { locale }
                    )}
                  </span>
                )}
                {price.discounts.map(({ id, label, amount }) => (
                  <span
                    key={id}
                    className="block font-semibold text-aquamarine-ink"
                  >
                    {label} · −{formatMoney(amount, locale)}
                  </span>
                ))}
              </>
            }
            locale={locale}
          >
            {price.discounts.length > 0 && (
              <del className="order-first text-navy-blue/55">
                {formatMoney(price.subtotal, locale)}
              </del>
            )}
          </CheckoutSummaryLine>
        </CheckoutSummarySection>
        <CheckoutSummarySection sectionKey="total" locale={locale}>
          <CheckoutSummaryLine
            label={m.checkoutSummaryItemTotal({}, { locale })}
            amount={price.total}
            locale={locale}
          />
        </CheckoutSummarySection>
      </CheckoutSummarySections>
      {renewal && (
        <div className="space-y-2 rounded-2xl border border-navy-blue/10 bg-white p-4 text-sm leading-6 text-navy-blue/75">
          <p className="font-semibold text-navy-blue">
            {m.unlimitedPassCheckoutAutoRenewSchedule(
              {
                amount: formatMoney(renewal.amount, locale),
                date: formatPassDate(renewal.nextRenewalOn, locale),
                days: formatCount(unlimitedPassDays, locale),
              },
              { locale }
            )}
          </p>
          <p>
            {m.unlimitedRenewalMonthlyComparison(
              {
                amount: formatMoney(
                  averageMonthlyRenewalPrice(renewal.amount),
                  locale
                ),
              },
              { locale }
            )}
          </p>
          <p>
            <Interpolate
              string={m.unlimitedPassCheckoutAutoRenewReminder({}, { locale })}
              mapping={{
                account: (label) => (
                  <Link
                    href={getAccountSectionPath(locale, "passes")}
                    target="_blank"
                    rel="noreferrer"
                    className={textLink({ tone: "inherit" })}
                  >
                    {label}
                  </Link>
                ),
                terms: (label) => (
                  <Link
                    href={renewal.termsPath}
                    prefetch={false}
                    target="_blank"
                    rel="noreferrer"
                    className={textLink({ tone: "inherit" })}
                  >
                    {label}
                  </Link>
                ),
              }}
            />
          </p>
        </div>
      )}
      {discountCodeEntryEnabled &&
        (appliedDiscountCode ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-aquamarine-green/40 bg-aquamarine-green/15 p-3 text-sm">
            <span>
              {m.entryPackCheckoutCodeApplied(
                { code: appliedDiscountCode },
                { locale }
              )}
            </span>
            <Button
              disabled={busy || quoteUnavailable}
              variant="link"
              type="button"
              onClick={() => updateCode()}
            >
              {m.checkoutDiscountCodeRemove({}, { locale })}
            </Button>
          </div>
        ) : (
          <PageForm
            className="space-y-2"
            earlyFields={["discountCode"]}
            onEarlyEntries={(entries) => {
              const code = entries.get("discountCode");
              if (Predicate.isString(code)) setDraft(code);
            }}
            onSubmit={(event) => {
              event.preventDefault();
              if (draft.trim() && !busy && !quoteUnavailable) updateCode(draft);
            }}
          >
            <label htmlFor={codeId} className="font-semibold text-sm">
              {m.checkoutDiscountCodeLabel({}, { locale })}
            </label>
            <div className="flex flex-wrap gap-2">
              <Input
                id={codeId}
                name="discountCode"
                disabled={busy || quoteUnavailable}
                className="min-w-40 flex-1"
                autoComplete="off"
                maxLength={160}
                value={draft}
                onChange={(event) => setDraft(event.currentTarget.value)}
              />
              <Button
                disabled={!isReady || !draft.trim() || busy || quoteUnavailable}
                variant="secondary"
                type="submit"
              >
                {m.checkoutDiscountCodeApply({}, { locale })}
              </Button>
            </div>
          </PageForm>
        ))}
      {price.total.value > 0 && <CheckoutPayProviderHandoff locale={locale} />}
      <div className="space-y-6">
        <p
          role="alert"
          className="empty:sr-only text-sm font-semibold text-burned-orange"
        >
          {error ??
            (renewalRequiresPayment &&
              m.unlimitedPassCheckoutAutoRenewRequiresPayment({}, { locale }))}
        </p>
        {renewalRequiresPayment && !quoteUnavailable && onSwitchToOneTime && (
          <Button
            disabled={busy}
            type="button"
            variant="secondary"
            onClick={() => void switchToOneTime()}
          >
            {m.unlimitedPassCheckoutSwitchToOneTime({}, { locale })}
          </Button>
        )}
        <CheckoutPayConsent
          checked={checked}
          disabled={busy || quoteUnavailable}
          {...(!renewal &&
            earlyStartRequest !== undefined && { earlyStartRequest })}
          id={consentId}
          locale={locale}
          onCheckedChange={setChecked}
          variant="pay"
        />
        {renewal && earlyStartRequest && (
          <ChoiceCard htmlFor={earlyStartConsentId}>
            <Checkbox
              id={earlyStartConsentId}
              className="mt-1"
              checked={earlyStartChecked}
              disabled={busy || quoteUnavailable}
              onCheckedChange={(value) => setEarlyStartChecked(value === true)}
            />
            <span className="text-sm leading-6 text-navy-blue/66">
              {earlyStartRequest}
            </span>
          </ChoiceCard>
        )}
        {renewal && (
          <ChoiceCard htmlFor={renewalConsentId}>
            <Checkbox
              id={renewalConsentId}
              className="mt-1"
              checked={renewalChecked}
              disabled={busy || quoteUnavailable}
              onCheckedChange={(value) => setRenewalChecked(value === true)}
            />
            <span className="text-sm leading-6 text-navy-blue/66">
              {m.unlimitedPassCheckoutAutoRenewConsent({}, { locale })}
            </span>
          </ChoiceCard>
        )}
        {quoteUnavailable ? (
          <Button
            type="button"
            onClick={returnExpiredQuoteToStatus ? goToStatus : onExpire}
          >
            {m.entryPackCheckoutRefreshQuote({}, { locale })}
          </Button>
        ) : (
          <CheckoutPaySubmitButton
            disabled={!consentComplete || busy || renewalRequiresPayment}
            locale={locale}
            onClick={submitPayment}
            pending={pay.isPending}
            total={price.total}
            variant="pay"
          />
        )}
      </div>
    </CheckoutPayCard>
  );
}
