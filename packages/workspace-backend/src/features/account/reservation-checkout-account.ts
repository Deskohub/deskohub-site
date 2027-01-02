import type { WorkspaceReservationKind } from "@deskohub/workspace-domain/features/reservation/reservation-kind";
import { Caller } from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { checkoutAccountAuthentication } from "../checkout/checkout-discount-runtime";
import {
  ContainerAccountContact,
  ContainerCurrentAccount,
} from "../customer-api/container-customer-account";
import { customerContainerServices } from "../customer-api/customer-container-services";
import { PublishedMarketingConsentLedger } from "../legal/backend/published-marketing-consent-ledger";
import { CustomerLastReservationService } from "../reservation/backend/customer-last-reservation.service";
import {
  answerReservationCheckoutAccount,
  readReservationCheckoutAccount,
} from "../reservation/reservation-checkout-account-read";

/**
 * The reservation form's account for the RPC caller's session, read over the
 * API's own database, lock and Dotypos with the website's checkout policy.
 */
export const readCallerReservationCheckoutAccount = Effect.fn(
  "account.readCallerReservationCheckoutAccount"
)(function* (kind: WorkspaceReservationKind) {
  const caller = yield* Caller;
  const container = yield* customerContainerServices;
  const authentication = checkoutAccountAuthentication.pipe(
    Layer.provide(Layer.succeed(Caller, caller))
  );
  const services = Layer.mergeAll(
    ContainerCurrentAccount,
    ContainerAccountContact,
    CustomerLastReservationService.Default.pipe(
      Layer.provide(ContainerDotypos)
    ),
    PublishedMarketingConsentLedger.Default
  ).pipe(Layer.provide(authentication), Layer.provide(container));

  return yield* readReservationCheckoutAccount(kind).pipe(
    // Never reuse a service that another caller's request built.
    Effect.provide(services, { local: true }),
    answerReservationCheckoutAccount
  );
});
