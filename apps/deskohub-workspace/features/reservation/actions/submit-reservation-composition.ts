import type { AcceptedPaymentDocuments } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
import { Effect, Layer } from "effect";
import { SavedPaymentMethodsReleaseGate } from "@/features/account/backend/account-release-gates";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CheckoutService } from "@/features/checkout/backend/checkout";
import { publicPayStateAuthorServices } from "@/features/checkout/backend/checkout/public-pay-state-author.server";
import { FioAccounts } from "@/features/checkout/backend/fio/fio-accounts.service";
import { m } from "@/features/i18n";
import { ReferralService } from "@/features/referrals";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";
import type { SubmitReservationInput } from "@/features/reservation/actions/submit-reservation-input";
import { BotProtectionService } from "@/shared/backend/bot-protection/bot-protection.service";
import { customerAgentNames } from "@/shared/bot-protection/customer-agents";
import { PublicSafeActionError } from "@/shared/utils/safe-action-client";
import { submitWorkspaceReservation } from "./submit-workspace-reservation";

const liveLayers = RememberedReferral.Cookies.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      CheckoutService.Live,
      CurrentCustomerAccount.Live,
      FioAccounts.Default,
      publicPayStateAuthorServices,
      ReferralService.Live
    )
  )
);

export const withReservationSubmitVerification = Effect.fnUntraced(function* <
  A,
  E,
  R,
>(
  {
    locale,
    savedCardId,
  }: Pick<SubmitReservationInput, "locale" | "savedCardId">,
  submit: Effect.Effect<A, E, R>
) {
  const botProtection = yield* BotProtectionService;
  // Pay submit: the customer's own purchase path, so verified customer
  // agents may start the hosted payment the customer completes.
  yield* botProtection
    .verifyHuman({
      verificationFailurePolicy: "allow",
      verifiedBots: { allow: customerAgentNames },
      callSite: "reservation.submit",
    })
    .pipe(
      Effect.catchTags({
        BotDetectedError: (cause) =>
          Effect.fail(
            new PublicSafeActionError({
              message: m.automatedRequestRejected({}, { locale }),
              cause,
            })
          ),
        BotVerificationError: (cause) =>
          Effect.fail(
            new PublicSafeActionError({
              message: m.reservationErrorMessage({}, { locale }),
              cause,
            })
          ),
      })
    );
  // Check before dispatch to either local checkout or the protected RPC.
  // Never downgrade a stale saved-card submission to an ordinary payment.
  if (
    savedCardId !== undefined &&
    !(yield* SavedPaymentMethodsReleaseGate.isOpen)
  )
    return yield* new PublicSafeActionError({
      message: m.reservationErrorMessage({}, { locale }),
    });
  return yield* submit;
});

export const submitReservationLocally = (
  input: SubmitReservationInput,
  documents: AcceptedPaymentDocuments
) =>
  submitWorkspaceReservation(input, documents).pipe(Effect.provide(liveLayers));
