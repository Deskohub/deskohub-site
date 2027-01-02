import { isCustomerAccountRefusal } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  type OrderId,
  orderIdSchema,
} from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  PassesRpcs,
  PassesUnavailable,
  RequirePassesHost,
} from "@deskohub/workspace-rpc";
import { Data, Effect, Layer } from "effect";
import {
  answerFailure,
  logUnavailableFailure,
} from "../../shared/answer-unavailable";
import { ServerAnalytics } from "../../shared/backend/analytics/server-analytics.service";
import { WorkspaceEmailLayer } from "../../shared/backend/config/email.config";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { requireProvenHost } from "../../shared/workspace-host";
import { orAccountAccessRefused } from "../account/account-rpc-handlers";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import { CustomerDotyposAdapter } from "../account/backend/customer-dotypos-adapter.service";
import { CustomerProfileService } from "../account/backend/customer-profile.service";
import { rpcCurrentCustomerAccount } from "../account/backend/rpc-current-customer-account";
import { checkoutAccountAuthentication } from "../checkout/checkout-discount-runtime";
import { ContainerCurrentAccount } from "../customer-api/container-customer-account";
import { AdvisoryAvailabilityInventory } from "../reservation/backend/availability-inventory";
import { GoogleCalendarWorkspaceLimitationsService } from "../reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import {
  readAccountEntryPackHoldings,
  readAccountUnlimitedPassHoldings,
} from "./backend/account-pass-holdings";
import { loadCoworkCustomerPasses } from "./backend/customer-cowork-passes";
import { resolveEntryPackGiftInvitation } from "./backend/entry-pack-gift";
import { queueCurrentBuyerGiftResend } from "./backend/entry-pack-gift-resend";
import { entryPackGiftSignIn } from "./backend/entry-pack-gift-sign-in";
import { cancelSessionUnlimitedAutoRenewal } from "./backend/unlimited-auto-renewal-management";
import { InvalidUnlimitedStartRange } from "./backend/unlimited-pass-capacity";
import { readUnlimitedPassStartDates } from "./backend/unlimited-pass-start-dates";

const accountDependencies = Layer.mergeAll(
  CustomerAccountSections.Default,
  CustomerDotyposAdapter.Default,
  ReviewAccounts.Default
).pipe(
  Layer.provideMerge(CustomerAccountLinkRepository.Default),
  Layer.provideMerge(checkoutAccountAuthentication),
  Layer.provideMerge(ContainerDotypos)
);

const currentAccount = CurrentCustomerAccount.Default.pipe(
  Layer.provide(accountDependencies)
);

// The Cowork form needs only the session, so Dotypos can't withhold a pass.
const coworkAccount = ContainerCurrentAccount.pipe(
  Layer.provide(checkoutAccountAuthentication)
);

const profiles = CustomerProfileService.Default.pipe(
  Layer.provide(accountDependencies)
);

// The capacity read asks Dotypos and the calendar limitations directly too.
const inventory = Layer.merge(
  AdvisoryAvailabilityInventory.Provider,
  WorkspaceReservationRepository.Default
).pipe(
  Layer.provideMerge(
    Layer.merge(
      ContainerDotypos,
      GoogleCalendarWorkspaceLimitationsService.Default.pipe(
        Layer.provide(
          Layer.merge(ContainerCalendarResources, ContainerGoogleCalendar)
        )
      )
    )
  )
);

const sections = CustomerAccountSections.Default.pipe(
  Layer.provide(CustomerAccountLinkRepository.Default),
  Layer.provide(checkoutAccountAuthentication)
);

/** The holdings couldn't tell the account's standing, and logged why. */
class PassStandingUnknown extends Data.TaggedError("PassStandingUnknown") {}

const passesUnavailable = answerFailure(
  () => new PassesUnavailable(),
  (error) =>
    isCustomerAccountRefusal(error) ||
    error instanceof InvalidUnlimitedStartRange ||
    error instanceof PassStandingUnknown
);

const resolveGiftInvitationFromLedger = (secret: string) =>
  resolveEntryPackGiftInvitation(secret).pipe(
    Effect.provide(SealedStateKeys.Default)
  );

const resendForCaller = (orderId: OrderId) =>
  queueCurrentBuyerGiftResend(orderId).pipe(
    Effect.provide(Layer.merge(rpcCurrentCustomerAccount, sections))
  );

const cancelForCaller = (orderId: OrderId) =>
  cancelSessionUnlimitedAutoRenewal(orderId).pipe(
    Effect.provide(
      Layer.mergeAll(
        checkoutAccountAuthentication,
        sections,
        WorkspaceEmailLayer.pipe(
          Layer.provide(
            Layer.succeed(ServerAnalytics, { capture: () => Effect.void })
          )
        )
      )
    )
  );

/** Tests replace the ledger reads and writes behind the caller's session. */
export const makePassesRpcHandlers = ({
  resolveGiftInvitation = resolveGiftInvitationFromLedger,
  resendGiftInvitation = resendForCaller,
  cancelAutoRenewal = cancelForCaller,
}: {
  readonly resolveGiftInvitation?: typeof resolveGiftInvitationFromLedger;
  readonly resendGiftInvitation?: typeof resendForCaller;
  readonly cancelAutoRenewal?: typeof cancelForCaller;
} = {}) =>
  PassesRpcs.toLayer(
    PassesRpcs.of({
      "Passes.accountEntryPacks": () =>
        passesUnavailable(
          collectCacheInvalidation(
            readAccountEntryPackHoldings(profiles).pipe(
              Effect.provide(currentAccount)
            )
          )
        ),
      "Passes.accountUnlimitedPasses": () =>
        passesUnavailable(
          collectCacheInvalidation(
            readAccountUnlimitedPassHoldings().pipe(
              // An unreadable account standing has no array to send.
              Effect.filterOrFail(
                (passes) => passes !== "unavailable",
                () => new PassStandingUnknown()
              ),
              Effect.provide(Layer.merge(currentAccount, inventory))
            )
          )
        ),
      "Passes.coworkBookingPasses": ({ restored }) =>
        passesUnavailable(
          loadCoworkCustomerPasses(
            restored && {
              passId: orderIdSchema.make(restored.passId),
              reservationId: workspaceReservationIdSchema.make(
                restored.reservationId
              ),
            }
          ).pipe(Effect.provide(coworkAccount))
        ),
      "Passes.unlimitedStartDates": Effect.fnUntraced(function* ({ startsOn }) {
        // A buyer's own unfinished purchases don't block them; anyone else
        // reads the anonymous availability.
        const session = yield* Effect.flatMap(
          CurrentCustomerAccount,
          ({ requireActive }) => requireActive
        ).pipe(
          Effect.provide(currentAccount),
          Effect.catchTag("CustomerAccountAccessError", (error) =>
            isCustomerAccountRefusal(error)
              ? Effect.undefined
              : Effect.asVoid(logUnavailableFailure("anonymous", error))
          ),
          passesUnavailable
        );
        return yield* passesUnavailable(
          readUnlimitedPassStartDates({
            ...(startsOn && { startsOn: plainDateStringSchema.make(startsOn) }),
            ...(session && { buyerAccountId: session.accountId }),
          }).pipe(Effect.provide(inventory))
        );
      }),
      "Passes.resolveEntryPackGiftInvitation": ({ secret }) =>
        passesUnavailable(
          resolveGiftInvitation(secret).pipe(
            Effect.map((invitation) =>
              invitation
                ? {
                    orderId: invitation.orderId,
                    email: invitation.email,
                    holderAccountId: invitation.holderAccountId,
                  }
                : null
            )
          )
        ),
      "Passes.entryPackGiftSignIn": ({ secret }) =>
        passesUnavailable(
          Effect.gen(function* () {
            const invitation = yield* resolveGiftInvitation(secret);
            if (!invitation) return null;
            const { currentUser } = yield* CustomerAuthentication;
            return entryPackGiftSignIn(invitation, yield* currentUser) ?? null;
          }).pipe(Effect.provide(checkoutAccountAuthentication))
        ),
      "Passes.resendEntryPackInvitation": ({ orderId }) =>
        passesUnavailable(resendGiftInvitation(orderIdSchema.make(orderId))),
      "Passes.cancelUnlimitedAutoRenewal": ({ orderId }) =>
        cancelAutoRenewal(orderIdSchema.make(orderId)).pipe(
          orAccountAccessRefused
        ),
    })
  ).pipe(
    Layer.merge(
      Layer.effect(RequirePassesHost, requireProvenHost(passesUnavailable))
    )
  );

export const PassesRpcHandlers = makePassesRpcHandlers();
