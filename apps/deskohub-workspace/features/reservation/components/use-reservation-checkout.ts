"use client";

import type { ReservationOrderIssuanceData } from "@deskohub/workspace-domain/features/reservation/reservation-order";
import { track } from "@vercel/analytics/react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type CheckoutSessionId,
  createCheckoutAttemptId,
  createCheckoutSessionId,
} from "@/features/checkout/checkout-identifiers";
import type { CheckoutSummary } from "@/features/checkout/checkout-summary";
import { payStateTokenQueryParam } from "@/features/checkout/pay-state-token-query";
import type { PreparedOfficeCheckout } from "@/features/checkout/prepared-office-checkout";
import { visitorConsent } from "@/features/cookie-consent";
import { captureAnalyticsEvent } from "@/features/cookie-consent/analytics-events";
import { type Locale, m } from "@/features/i18n";
import type { OrderId } from "@/features/order";
import { parseReferralCode } from "@/features/referrals/client";
import { forgetSettledReferralCode } from "@/features/referrals/referral-code-cookie";
import { preparePayState } from "@/features/reservation/actions/prepare-pay-state";
import {
  getReservationAnalyticsProperties,
  type ReservationPrePaymentOutcome,
} from "@/features/reservation/reservation-analytics";
import type { ReservationPeople } from "@/features/reservation-invitees/reservation-people";
import { leaveDocument } from "@/shared/browser/document-navigation";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";

/** What a space can send to checkout beside its reservation. */
export type CheckoutExtras = {
  /** The held price an edited office booking showed. */
  readonly displayedOfficePrice?: CheckoutSummary;
  /** The Entry pack that pays for a desk. */
  readonly entryPackId?: OrderId;
  /** Who is coming to an office or Team Table. */
  readonly people?: ReservationPeople;
};

type ReservationCheckoutDetails = CheckoutExtras & {
  readonly advertisedPriceToken: string;
  readonly siteToolEntryPackQuote?: true;
  readonly customer?: "account";
  readonly marketingConsent?: boolean;
  /** Labels a `marketingConsent: true` given through a site tool. */
  readonly marketingConsentSource?: "site_tool";
  readonly reservation: ReservationOrderIssuanceData;
};

type PreparedCheckout = {
  readonly status: "ready" | "pricing_changed";
  readonly redirectUrl: string;
  /** When the Pay page stops accepting the prepared state. */
  readonly expiresAt: string;
  readonly preparedOffice?: PreparedOfficeCheckout;
};

/** The booking this same submission already made, paid or being paid. */
type ExistingBooking = {
  readonly status: "existing_booking";
  readonly redirectUrl: string;
};

/**
 * Where a checkout submission led: the prepared Pay page, the booking it
 * already made or an error message.
 */
export type CheckoutSubmission =
  | PreparedCheckout
  | ExistingBooking
  | { readonly status: "error"; readonly message: string };

export type UseReservationCheckoutOptions = {
  readonly initialCheckoutSessionId?: CheckoutSessionId;
  readonly locale: Locale;
  /**
   * Receives the Pay state of the hold checkout just made, so a customer who
   * comes back from payment doesn't find the place taken by their own hold.
   */
  readonly onHoldPrepared: (payStateToken: string) => void;
  /** Replaces the error message when the server refuses the offer itself. */
  readonly onOfferRefused?: (outcome: {
    readonly earlierBookingReleased: boolean;
  }) => void;
};

export function useReservationCheckout({
  initialCheckoutSessionId,
  locale,
  onHoldPrepared,
  onOfferRefused,
}: UseReservationCheckoutOptions) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const hasTrackedSuccessfulSubmission = useRef(false);
  const lastSubmittedReservationRef = useRef<string | null>(null);
  const [checkoutSessionId] = useState(
    () => initialCheckoutSessionId ?? createCheckoutSessionId()
  );
  const [checkoutAttemptId, setCheckoutAttemptId] = useState(
    createCheckoutAttemptId
  );
  const [submissionError, setSubmissionError] = useState<string>();
  const analyticsProperties = useMemo(
    () => getReservationAnalyticsProperties(searchParams),
    [searchParams]
  );
  const capturePrePaymentOutcome = useCallback(
    (outcome: ReservationPrePaymentOutcome) => {
      if (!visitorConsent.accepts("analytics")) return;
      captureAnalyticsEvent("pre-payment outcome", { outcome });
    },
    []
  );
  const {
    executeAsync: prepareCheckout,
    hasSucceeded,
    input,
    isExecuting,
    reset,
    result,
  } = useWorkspaceAction(preparePayState, {
    onSuccess: ({ data, input }) => {
      if (data && "settledReferralCode" in data) {
        const settledCode = parseReferralCode(data.settledReferralCode);
        if (settledCode !== undefined) forgetSettledReferralCode(settledCode);
      }
      if (data?.status === "error") {
        if (
          onOfferRefused &&
          "reason" in data &&
          data.reason === "entry_pack_unavailable"
        ) {
          onOfferRefused({
            earlierBookingReleased: data.earlierBookingReleased === true,
          });
          return;
        }
        setSubmissionError(data.message);
        return;
      }

      const existingBooking = getExistingBooking(data);
      if (existingBooking) {
        // A new document drops this form, so a booking started from the status
        // page is a new one.
        leaveDocument(existingBooking.redirectUrl);
        return;
      }

      const prepared = getPreparedCheckout(data, input.reservation);
      if (!prepared) {
        setSubmissionError(m.reservationErrorMessage({}, { locale }));
        return;
      }

      if (
        !hasTrackedSuccessfulSubmission.current &&
        visitorConsent.accepts("analytics")
      ) {
        hasTrackedSuccessfulSubmission.current = true;
        track("workspace_checkout_started", analyticsProperties);
      }

      const payStateToken = new URLSearchParams(
        prepared.redirectUrl.split("?")[1]
      ).get(payStateTokenQueryParam);
      if (payStateToken) onHoldPrepared(payStateToken);

      router.push(prepared.redirectUrl);
    },
    onError: ({ error }) => {
      setSubmissionError(
        error.serverError || m.reservationErrorMessage({}, { locale })
      );
    },
    onTransportError: () => {
      capturePrePaymentOutcome("transport_error");
      setSubmissionError(m.reservationErrorMessage({}, { locale }));
    },
  });
  // During a retry, the action can expose its new input with the previous result.
  const preparedCheckout = hasSucceeded
    ? getPreparedCheckout(result.data, input.reservation)
    : undefined;
  const hasPreparedPayRedirect =
    preparedCheckout !== undefined ||
    (hasSucceeded && getExistingBooking(result.data) !== undefined);
  // Leaving for the next page finishes the preparation. Next keeps this page
  // mounted but hidden, which cleans up its effects, and the browser may keep
  // the whole document; either way Back must find the form, not the prepared
  // redirect.
  const finishPreparation = useEffectEvent(reset);
  useEffect(() => {
    if (!hasPreparedPayRedirect) return;
    const finishWhenRestored = (event: PageTransitionEvent) => {
      if (event.persisted) finishPreparation();
    };
    window.addEventListener("pageshow", finishWhenRestored);
    return () => {
      window.removeEventListener("pageshow", finishWhenRestored);
      finishPreparation();
    };
  }, [hasPreparedPayRedirect]);
  const failedCheckout = (message?: string): CheckoutSubmission => ({
    status: "error",
    message: message || m.reservationErrorMessage({}, { locale }),
  });

  const startCheckout = async (
    details: ReservationCheckoutDetails
  ): Promise<CheckoutSubmission> => {
    if (preparedCheckout) return preparedCheckout;

    setSubmissionError(undefined);
    hasTrackedSuccessfulSubmission.current = false;
    window.scrollTo({ top: 0, behavior: "instant" });

    const reservationFingerprint = JSON.stringify([
      details.reservation,
      details.people,
      details.entryPackId,
    ]);
    const effectiveCheckoutAttemptId =
      lastSubmittedReservationRef.current &&
      lastSubmittedReservationRef.current !== reservationFingerprint
        ? createCheckoutAttemptId()
        : checkoutAttemptId;
    if (effectiveCheckoutAttemptId !== checkoutAttemptId) {
      setCheckoutAttemptId(effectiveCheckoutAttemptId);
    }
    lastSubmittedReservationRef.current = reservationFingerprint;

    const identifiers = {
      checkoutAttemptId: effectiveCheckoutAttemptId,
      checkoutSessionId,
      locale,
    };
    // The action callbacks above update the page; the returned submission
    // reports the same outcome to callers such as a site tool.
    return prepareCheckout({ ...details, ...identifiers }).then(
      ({ data, serverError }) =>
        data?.status === "error"
          ? failedCheckout(data.message)
          : (getExistingBooking(data) ??
            getPreparedCheckout(data, details.reservation) ??
            failedCheckout(serverError)),
      () => failedCheckout()
    );
  };

  return {
    capturePrePaymentOutcome,
    clearSubmissionError: () => setSubmissionError(undefined),
    hasPreparedPayRedirect,
    isPreparingCheckout: isExecuting || hasPreparedPayRedirect,
    preparedCheckout,
    isSubmittingCheckout: isExecuting,
    setSubmissionError,
    startCheckout,
    submissionError,
  };
}

const getExistingBooking = (
  data: { readonly status: string; readonly redirectUrl?: string } | undefined
): ExistingBooking | undefined =>
  data?.status === "existing_booking" && data.redirectUrl
    ? { status: "existing_booking", redirectUrl: data.redirectUrl }
    : undefined;

const getPreparedCheckout = (
  data:
    | {
        readonly status: string;
        readonly redirectUrl?: string;
        readonly expiresAt?: string;
        readonly preparedOffice?: PreparedOfficeCheckout;
      }
    | undefined,
  reservation: Parameters<typeof preparePayState>[0]["reservation"] | undefined
): PreparedCheckout | undefined => {
  if (
    !reservation ||
    (data?.status !== "ready" && data?.status !== "pricing_changed") ||
    !data.redirectUrl ||
    !data.expiresAt
  ) {
    return undefined;
  }
  const { preparedOffice } = data;
  if (
    reservation.kind === "office" &&
    (!preparedOffice ||
      preparedOffice.startsOn !== reservation.startsOn ||
      preparedOffice.endsOn !== reservation.endsOn ||
      preparedOffice.seats !== reservation.seats)
  ) {
    return undefined;
  }
  return {
    status: data.status,
    redirectUrl: data.redirectUrl,
    expiresAt: data.expiresAt,
    ...(preparedOffice && { preparedOffice }),
  };
};
