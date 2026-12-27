import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Caller, PayStateRejected } from "@deskohub/workspace-rpc";
import { Effect, Layer, Option } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { requireAccountActivity } from "../account/backend/customer-account-activity";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerDotyposAdapter } from "../account/backend/customer-dotypos-adapter.service";
import { requireLinkedCustomerAccount } from "../account/backend/linked-customer-account";
import { callerAccessCookie } from "../reservation/backend/caller-access-cookie";
import { openHeldReservationLink } from "../reservation/backend/held-reservation-link";
import { openReservationAccessCookie } from "../reservation/backend/reservation-access-cookie";
import { ReservationAuthorizationUnavailableError } from "../reservation/backend/reservation-authorization-error";
import { authorizeReservationCustomer } from "../reservation/backend/reservation-customer-authorization";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { makeReviewSandboxOwnership } from "../review-accounts/backend/review-sandbox-ownership";
import { CheckoutPaymentPageService } from "./backend/checkout/checkout-payment-page.service";
import { PaymentPageProviderStatus } from "./backend/checkout/payment-page-provider-status";
import { checkoutAccountAuthentication } from "./checkout-discount-runtime";
import { checkoutProviderLookup } from "./checkout-payment-lookup";

export const reservationPaymentAuthorization = Effect.gen(function* () {
  const accounts = yield* CurrentCustomerAccount;
  const links = yield* CustomerAccountLinkRepository;
  const reservations = yield* WorkspaceReservationRepository;
  const isSandboxOrder = yield* makeReviewSandboxOwnership;
  return ({
    orderId,
    accessCookie,
  }: Pick<
    Parameters<CheckoutPaymentPageService["Service"]["reopen"]>[0],
    "orderId" | "accessCookie"
  >) =>
    authorizeReservationCustomer({
      orderId,
      capability: accessCookie
        ? openHeldReservationLink({
            open: (options) =>
              openReservationAccessCookie(
                { orderId, value: accessCookie },
                options
              ),
            isBookingRunning: reservations.isBookingRunning(orderId),
          }).pipe(Effect.map(Option.isSome))
        : Effect.succeed(false),
      author: true,
      customer: true,
      activeAccountId: accounts.requireActive.pipe(
        Effect.tap(({ accountId }) => requireAccountActivity(links, accountId)),
        Effect.map(({ accountId }) => accountId)
      ),
      linkedAccount: requireLinkedCustomerAccount.pipe(
        Effect.provideService(CurrentCustomerAccount, accounts),
        Effect.tap(({ accountId }) => requireAccountActivity(links, accountId))
      ),
      findReservation: reservations.findById,
      isSandboxOrder,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ReservationAuthorizationUnavailableError({ orderId, cause })
      )
    );
});

export const reservationPaymentAccount =
  CurrentCustomerAccount.resolvingThrough(
    CustomerDotyposAdapter.Default.pipe(Layer.provide(ContainerDotypos))
  ).pipe(
    Layer.provide(
      Layer.mergeAll(CustomerAccountSections.Default, ReviewAccounts.Default)
    ),
    Layer.provideMerge(CustomerAccountLinkRepository.Default),
    Layer.provide(checkoutAccountAuthentication)
  );

const providerStatus = (mockPayments: boolean) =>
  Layer.unwrap(
    checkoutProviderLookup(mockPayments).pipe(
      Effect.map(({ timeout, lookup }) =>
        PaymentPageProviderStatus.withProviderLookup(
          timeout,
          Effect.succeed(lookup)
        )
      )
    )
  );

const services = (mockPayments: boolean) =>
  CheckoutPaymentPageService.withAuthorization(
    reservationPaymentAuthorization
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        reservationPaymentAccount,
        providerStatus(mockPayments),
        CheckoutPaymentPageService.repositories
      )
    )
  );

export const reopenPaymentPageRpc = Effect.fnUntraced(function* ({
  orderId: rawOrderId,
  mockPayments,
}: {
  readonly orderId: string;
  readonly mockPayments?: true;
}) {
  const { locale } = yield* Caller;
  const orderId = workspaceReservationIdSchema.make(rawOrderId);
  const accessCookie = yield* callerAccessCookie(orderId);
  return yield* collectCacheInvalidation(
    Effect.flatMap(CheckoutPaymentPageService, (pages) =>
      pages.reopen({ locale, orderId, accessCookie })
    ).pipe(
      Effect.provide(services(mockPayments === true)),
      answerFailure(() => new PayStateRejected())
    )
  );
});
