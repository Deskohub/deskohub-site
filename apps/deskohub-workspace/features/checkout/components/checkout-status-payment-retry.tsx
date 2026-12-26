"use client";

import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { preparePaymentRetry } from "@/features/checkout/actions/prepare-payment-retry";
import { CheckoutBanner } from "@/features/checkout/components/checkout-banner";
import { type Locale, m } from "@/features/i18n";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { leaveDocument } from "@/shared/browser/document-navigation";
import { Button } from "@/shared/components/ui/button";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";

type PaymentRetryStart = NonNullable<
  Awaited<ReturnType<typeof preparePaymentRetry>>["data"]
>;
type Refusal = Exclude<PaymentRetryStart, { readonly state: "ready" }>;

const refusalReasonMessage = {
  paid: m.reservationPaymentRetryPaid,
  payment_in_progress: m.reservationPaymentRetryInProgress,
  late_payment: m.reservationPaymentRetryLatePayment,
  superseded: m.reservationPaymentRetrySuperseded,
  reservation_cancelled: m.reservationPaymentRetryCancelled,
  reservation_ended: m.reservationPaymentRetryEnded,
  details_unavailable: m.reservationPaymentRetryUnavailable,
  needs_review: m.reservationPaymentRetryUnavailable,
};

const getRefusalMessage = (refusal: Refusal) => {
  if (refusal.state === "refused") {
    return refusal.reason
      ? refusalReasonMessage[refusal.reason]
      : m.reservationPaymentRetryUnavailable;
  }
  return refusal.state === "spot_unavailable"
    ? m.reservationPaymentRetrySpotUnavailable
    : m.reservationPaymentRetrySettling;
};

/** Whether the order has a payment, or may still get one: never book anew. */
const hasPayment = (refusal: Refusal) =>
  refusal.state === "payment_settling" ||
  (refusal.state === "refused" &&
    (refusal.reason === "paid" ||
      refusal.reason === "payment_in_progress" ||
      refusal.reason === "late_payment"));

/**
 * The status page's action row led by a button that pays the same order
 * again on its Pay page. When the order can't be paid again in place,
 * `fallback`, the link that books the selection again, takes the button's
 * place, taking the button's focus, after a notice that says why, and the
 * status refreshes. An order that has a payment, or may still get one, never
 * offers a new booking: it keeps the button beside its notice until the
 * refreshed status replaces both. A failure shows in an alert region that
 * stays mounted.
 */
export function CheckoutStatusPaymentRetry({
  children,
  className,
  fallback,
  locale,
  orderId,
}: {
  readonly children?: ReactNode;
  readonly className: string;
  readonly fallback: ReactNode;
  readonly locale: Locale;
  readonly orderId: WorkspaceReservationId;
}) {
  const router = useRouter();
  const rowRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // Whether the button had focus when asked, and still had it (or lost it
  // only to its own pending state) when refused; its fallback then takes it.
  const askedWithFocus = useRef(false);
  const refusedWithFocus = useRef(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const showError = () =>
    setErrorMessage(m.checkoutPaymentRetryError({}, { locale }));
  const { execute, isExecuting } = useWorkspaceAction(preparePaymentRetry, {
    onSuccess: ({ data }) => {
      if (!data) {
        showError();
        return;
      }
      if (data.state === "ready") {
        // A new document: the router would revive the Pay page this tab
        // submitted before, still pending its first payment.
        if (leaveDocument(data.payUrl)) setLeaving(true);
        else showError();
        return;
      }
      refusedWithFocus.current =
        !hasPayment(data) &&
        askedWithFocus.current &&
        (document.activeElement === null ||
          document.activeElement === document.body ||
          document.activeElement === buttonRef.current);
      setRefusal(data);
      // The refusal may come from a status that changed since the page
      // rendered, such as a payment that arrived meanwhile.
      router.refresh();
    },
    onError: ({ error }) => {
      setErrorMessage(
        error.serverError || m.checkoutPaymentRetryError({}, { locale })
      );
    },
    onTransportError: showError,
  });
  const pending = isExecuting || leaving;
  const showsFallback = refusal !== null && !hasPayment(refusal);

  useEffect(() => {
    if (!showsFallback || !refusedWithFocus.current) return;
    refusedWithFocus.current = false;
    const fallbackControl = rowRef.current?.firstElementChild;
    if (fallbackControl instanceof HTMLElement) fallbackControl.focus();
  }, [showsFallback]);

  const retry = () => {
    if (pending) return;
    askedWithFocus.current = document.activeElement === buttonRef.current;
    setErrorMessage(null);
    setRefusal(null);
    execute({ locale, orderId });
  };

  return (
    <>
      <div aria-live="polite">
        {refusal && (
          <div className="mt-8" id="checkout-status-payment-retry-refusal">
            <CheckoutBanner live={false}>
              {getRefusalMessage(refusal)({}, { locale })}
            </CheckoutBanner>
          </div>
        )}
      </div>
      <div className={className} ref={rowRef}>
        {showsFallback ? (
          fallback
        ) : (
          <Button
            id="checkout-status-try-payment-again"
            onClick={retry}
            pending={pending}
            ref={buttonRef}
            size="lg"
            type="button"
          >
            {m.checkoutPaymentRetryButton({}, { locale })}
          </Button>
        )}
        {children}
      </div>
      <div role="alert">
        {!!errorMessage && (
          <div className="mt-4">
            <CheckoutBanner live={false}>{errorMessage}</CheckoutBanner>
          </div>
        )}
      </div>
    </>
  );
}
