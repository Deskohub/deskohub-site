"use server";

import { earlierBookingReleaseOf } from "@deskohub/workspace-domain/features/reservation/earlier-booking-release";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { env } from "@/env";
import {
  CustomerAccountContactService,
  CustomerAccountSections,
} from "@/features/account";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { m } from "@/features/i18n";
import { OfficeReleaseGate } from "@/features/office/backend/office-release-gate";
import { CoworkPassesReleaseGate } from "@/features/passes/backend/cowork-passes-release-gate";
import { EntryPackUnavailableError } from "@/features/passes/backend/entry-pack-redemption";
import { ReferralService } from "@/features/referrals";
import { ReferralReleaseGateRequest } from "@/features/referrals/referral-release-gate.server";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";
import { OvernightStayReleaseGate } from "@/features/reservation/backend/overnight-stay-release-gate";
import {
  prepareWorkspacePayState,
  ReservationBooking,
} from "@/features/reservation/backend/reservation-booking.service";
import { TeamTableReleaseGate } from "@/features/team-table/backend/team-table-release-gate";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";
import { checkoutBackend } from "@/shared/rpc/workspace-backend-preview.server";
import { PublicSafeActionError } from "@/shared/utils/safe-action-client";
import {
  type PreparePayStateInput,
  preparePayStateSchema,
} from "./prepare-pay-state.schema";
import { getPreparePayStateDeadline } from "./prepare-pay-state-deadline";
import {
  reservationFailureMessage,
  toExistingBooking,
  toReservationFormError,
  verifyReservationFormHuman,
} from "./prepare-pay-state-form";
import { preparePayStateRemotely } from "./prepare-pay-state-transport.server";

const releaseGates = Layer.mergeAll(
  ReferralReleaseGateRequest,
  CoworkPassesReleaseGate.Live,
  OfficeReleaseGate.Live,
  TeamTableReleaseGate.Live,
  OvernightStayReleaseGate.Live
);
const localBooking = RememberedReferral.Cookies.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ReservationBooking.Live,
      ReferralService.Live,
      CustomerAccountSections.Live,
      CurrentCustomerAccount.Live,
      CustomerAccountContactService.Live
    )
  ),
  Layer.provideMerge(releaseGates),
  Layer.provide(WorkspaceDatabase.Default),
  Layer.provide(VercelQueuePublisher)
);

const preparePayStateAction = defineWorkspaceAction(
  {
    logInput: false,
    operation: "checkout.prepare-pay-state",
    deadline: getPreparePayStateDeadline(env.VERCEL_ENV),
    schema: preparePayStateSchema,
  },
  Effect.fnUntraced(
    function* (input: PreparePayStateInput) {
      yield* verifyReservationFormHuman(input.locale);
      const { siteToolEntryPackQuote, ...submission } = input;
      if (siteToolEntryPackQuote && !submission.entryPackId) {
        return yield* new EntryPackUnavailableError({});
      }
      const booking = {
        ...submission,
        ...(siteToolEntryPackQuote && { requireEntryPackQuote: true as const }),
      };
      const backend = yield* checkoutBackend.pipe(
        Effect.mapError(
          (cause) =>
            new PublicSafeActionError({
              message: m.reservationErrorMessage({}, { locale: input.locale }),
              cause,
            })
        )
      );
      if (backend.transport !== "local") {
        return yield* preparePayStateRemotely(booking, backend.preview).pipe(
          Effect.provide(ReferralReleaseGateRequest)
        );
      }
      return yield* Effect.gen(function* () {
        if (
          submission.entryPackId &&
          !(yield* CoworkPassesReleaseGate.isOpen)
        ) {
          return yield* new EntryPackUnavailableError({});
        }
        return yield* prepareWorkspacePayState(booking);
      }).pipe(
        Effect.provide(localBooking),
        Effect.catchTag("CheckoutAttemptBookedError", ({ reservationId }) =>
          Effect.succeed(toExistingBooking(reservationId, input.locale))
        ),
        Effect.mapError((error) =>
          error instanceof EntryPackUnavailableError
            ? error
            : toReservationFormError(input)(error)
        )
      );
    },
    (effect, input) =>
      effect.pipe(
        Effect.catchTag("EntryPackUnavailableError", (failure) =>
          Effect.succeed({
            status: "error" as const,
            reason: "entry_pack_unavailable" as const,
            message: m.reservationErrorMessage({}, { locale: input.locale }),
            ...earlierBookingReleaseOf(failure),
          })
        ),
        Effect.map((result) =>
          result.status === "error"
            ? {
                ...result,
                message: reservationFailureMessage({
                  reason: result.message,
                  taken: false,
                  failure: result,
                  locale: input.locale,
                }),
              }
            : result
        )
      )
  )
);

export const preparePayState: typeof preparePayStateAction = async (
  ...args: Parameters<typeof preparePayStateAction>
) => {
  "use server";
  return await preparePayStateAction(...args);
};
