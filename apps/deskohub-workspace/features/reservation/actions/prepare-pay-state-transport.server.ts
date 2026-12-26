import { catchRecoverableCause } from "@deskohub/workspace-backend/shared/recoverable-cause";
import { payStateSubmissionSchema } from "@deskohub/workspace-domain/features/checkout/pay-state-submission";
import { preparePayStateAnalyticsSchema } from "@deskohub/workspace-domain/features/checkout/prepare-pay-state-analytics";
import { preparePayStateResponseSchema } from "@deskohub/workspace-domain/features/checkout/prepare-pay-state-result";
import { earlierBookingReleaseOf } from "@deskohub/workspace-domain/features/reservation/earlier-booking-release";
import { CheckoutAnalytics } from "@/features/checkout/backend/analytics";
import {
  cookieAnalyticsChoiceOf,
  publishedPrivacyNoticeVersion,
} from "@/features/legal/backend/analytics-consent-mirror";
import { updateInvalidatedTags } from "@/shared/backend/cache-invalidation";
import { WorkspaceActionDeadlineAt } from "@/shared/backend/workspace-action";
import "server-only";

import { Clock, Duration, Effect, Option, Schema } from "effect";
import { checkoutDiscountRelease } from "@/features/checkout/backend/checkout/checkout-discount-transport.server";
import { m } from "@/features/i18n";
import { getLegalDocumentVersion } from "@/features/legal/document-version";
import { OfficeReleaseGate } from "@/features/office/backend/office-release-gate";
import { CoworkPassesReleaseGate } from "@/features/passes/backend/cowork-passes-release-gate";
import { EntryPackUnavailableError } from "@/features/passes/backend/entry-pack-redemption";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";
import { OvernightStayReleaseGate } from "@/features/reservation/backend/overnight-stay-release-gate";
import { TeamTableReleaseGate } from "@/features/team-table/backend/team-table-release-gate";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import type { checkoutBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import {
  PublicSafeActionError,
  type SafeActionFailure,
} from "@/shared/utils/safe-action-client";
import { reservationFailureMessage } from "./prepare-pay-state-form";

export const checkoutRelease = Effect.fnUntraced(function* (
  operation: Parameters<typeof checkoutDiscountRelease>[0]
) {
  return {
    ...(yield* checkoutDiscountRelease(operation)),
    ...(yield* Effect.all({
      coworkPasses: CoworkPassesReleaseGate.isOpen,
      office: OfficeReleaseGate.isOpen,
      teamTable: TeamTableReleaseGate.isOpen,
      overnight: OvernightStayReleaseGate.isOpen,
    })),
  };
});

export const preparePayStateRemotely = Effect.fnUntraced(function* (
  submission: typeof payStateSubmissionSchema.Type,
  preview: Effect.Success<typeof checkoutBackend>["preview"]
) {
  const { locale } = submission;
  const headers = yield* currentRequestHeaders;
  const caller = RequestCaller.protectedReservation(headers, locale);
  const release = yield* checkoutRelease("affirm_advertisement");
  const referralCode = yield* RememberedReferral.browserCode;
  const fallback = (cause: SafeActionFailure) =>
    new PublicSafeActionError({
      message: m.reservationErrorMessage({}, { locale }),
      cause,
    });
  const encoded = yield* Schema.encodeEffect(
    Schema.fromJsonString(payStateSubmissionSchema)
  )(submission).pipe(
    Effect.flatMap(
      Schema.decodeEffect(Schema.fromJsonString(Schema.JsonObject))
    ),
    Effect.mapError(fallback)
  );
  const analyticsChoice = Option.getOrUndefined(
    cookieAnalyticsChoiceOf({
      cookieHeader: headers.get("cookie") ?? "",
      locale,
    })
  );
  const analyticsConsent = analyticsChoice && {
    decision: analyticsChoice.decision,
    locale: analyticsChoice.locale,
    ...Option.match(analyticsChoice.decidedAt, {
      onSome: (instant) => ({ decidedAt: instant.toString() }),
      onNone: () => ({}),
    }),
    documentHash: yield* publishedPrivacyNoticeVersion(analyticsChoice.locale),
  };
  // Leave time for response encoding even if the RPC uses most of the deadline.
  const responseDeadline = (yield* WorkspaceActionDeadlineAt) - 250;
  const rpcBudget = Duration.millis(
    Math.max(0, responseDeadline - (yield* Clock.currentTimeMillis))
  );
  const remoteTimeout = () =>
    new PublicSafeActionError({
      message: m.actionTimedOut({}, { locale }),
    });
  if (Duration.toMillis(rpcBudget) === 0) return yield* remoteTimeout();
  const wireResult = yield* withWorkspaceRpcClient(
    caller,
    preview,
    (client) =>
      client.preparePayState({
        submission: encoded,
        release,
        ...(analyticsConsent && { analyticsConsent }),
        ...(referralCode !== undefined && { referralCode }),
        ...(submission.marketingConsent === true && {
          marketingDocumentHash: getLegalDocumentVersion(
            locale,
            "marketing-communications"
          ),
        }),
      }),
    "protected-reservation",
    rpcBudget
  ).pipe(
    Effect.mapError(
      (cause) =>
        new PublicSafeActionError({
          message: m.reservationErrorMessage({}, { locale }),
          cause,
        })
    ),
    Effect.timeoutOrElse({
      duration: rpcBudget,
      orElse: () => Effect.fail(remoteTimeout()),
    }),
    Effect.flatMap(updateInvalidatedTags)
  );

  const { analytics, forgetReferral } = wireResult;
  const deliveryMillis = Math.min(
    2_000,
    responseDeadline - (yield* Clock.currentTimeMillis)
  );
  if (deliveryMillis > 0 && analytics !== undefined) {
    yield* captureBookingAnalytics(analytics).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(deliveryMillis),
        orElse: () =>
          Effect.logWarning("Reservation preparation delivery timed out"),
      })
    );
  }
  const result = yield* Schema.decodeUnknownEffect(
    preparePayStateResponseSchema
  )(wireResult).pipe(Effect.mapError(fallback));
  if (result.status !== "rejected") {
    return forgetReferral === true && referralCode !== undefined
      ? { ...result, settledReferralCode: referralCode }
      : result;
  }
  if (result.reason === "entry_pack_unavailable") {
    return yield* new EntryPackUnavailableError(
      earlierBookingReleaseOf(result)
    );
  }
  const messages = {
    unavailable: m.reservationErrorMessage,
    not_booked: m.reservationErrorMessage,
    undeliverable: m.contactValidationEmailUndeliverable,
    unauthenticated: m.accountSessionExpired,
    deletion_pending: m.accountDeletionPendingError,
  };
  return yield* new PublicSafeActionError({
    message: reservationFailureMessage({
      reason: messages[result.reason]({}, { locale }),
      taken: result.reason === "unavailable",
      failure: result,
      locale,
    }),
  });
});

const captureBookingAnalytics = Effect.fnUntraced(
  function* (wireEvents: typeof Schema.Json.Type) {
    const events = yield* Schema.decodeUnknownEffect(
      preparePayStateAnalyticsSchema
    )(wireEvents);
    const analytics = yield* CheckoutAnalytics;
    for (const event of events) {
      switch (event._tag) {
        case "ReservationStarted":
          yield* analytics.reservationStarted({
            reservation: { id: event.reservationId },
            timestamp: event.timestamp,
          });
          break;
        case "AvailabilityResult":
          yield* analytics.availabilityResult(event);
          break;
        case "PrePaymentOutcome":
          yield* analytics.prePaymentOutcome(event);
          break;
      }
    }
  },
  (effect) =>
    effect.pipe(
      Effect.provide(CheckoutAnalytics.Live),
      catchRecoverableCause(() =>
        Effect.logWarning("Reservation preparation analytics were not captured")
      )
    )
);
