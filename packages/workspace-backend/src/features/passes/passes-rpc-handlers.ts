import {
  type OrderId,
  orderIdSchema,
} from "@deskohub/workspace-domain/features/order/order";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { PassesRpcs, PassesUnavailable } from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { ServerAnalytics } from "../../shared/backend/analytics/server-analytics.service";
import { WorkspaceEmailLayer } from "../../shared/backend/config/email.config";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { accountAccessRefused } from "../account/account-rpc-handlers";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerDotyposAdapter } from "../account/backend/customer-dotypos-adapter.service";
import { CustomerProfileService } from "../account/backend/customer-profile.service";
import { rpcCurrentCustomerAccount } from "../account/backend/rpc-current-customer-account";
import { checkoutAccountAuthentication } from "../checkout/checkout-discount-runtime";
import { AdvisoryAvailabilityInventory } from "../reservation/backend/availability-inventory";
import { GoogleCalendarWorkspaceLimitationsService } from "../reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import {
  readAccountEntryPackHoldings,
  readAccountUnlimitedPassHoldings,
} from "./backend/account-pass-holdings";
import { resolveEntryPackGiftInvitation } from "./backend/entry-pack-gift";
import { queueCurrentBuyerGiftResend } from "./backend/entry-pack-gift-resend";
import { cancelSessionUnlimitedAutoRenewal } from "./backend/unlimited-auto-renewal-management";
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

const passesUnavailable = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError(() => new PassesUnavailable()));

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
                () => new PassesUnavailable()
              ),
              Effect.provide(Layer.merge(currentAccount, inventory))
            )
          )
        ),
      "Passes.unlimitedStartDates": Effect.fnUntraced(function* ({
        startsOn,
        predecessorOrderIds,
      }) {
        // Superseding a predecessor's holds needs its signed-in buyer; anyone
        // else reads the anonymous availability.
        const session = predecessorOrderIds?.length
          ? yield* Effect.flatMap(
              CurrentCustomerAccount,
              ({ requireActive }) => requireActive
            ).pipe(
              Effect.provide(currentAccount),
              Effect.catchTag(
                "CustomerAccountAccessError",
                () => Effect.undefined
              ),
              passesUnavailable
            )
          : undefined;
        return yield* passesUnavailable(
          readUnlimitedPassStartDates({
            ...(startsOn && { startsOn: plainDateStringSchema.make(startsOn) }),
            ...(session &&
              predecessorOrderIds && {
                buyerAccountId: session.accountId,
                predecessorOrderIds: predecessorOrderIds.map((id) =>
                  orderIdSchema.make(id)
                ),
              }),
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
      "Passes.resendEntryPackInvitation": ({ orderId }) =>
        passesUnavailable(resendGiftInvitation(orderIdSchema.make(orderId))),
      "Passes.cancelUnlimitedAutoRenewal": ({ orderId }) =>
        cancelAutoRenewal(orderIdSchema.make(orderId)).pipe(
          Effect.mapError(accountAccessRefused)
        ),
    })
  );

export const PassesRpcHandlers = makePassesRpcHandlers();
