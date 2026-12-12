import type { GoogleCalendarConfigError } from "@deskohub/google-calendar/errors";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import {
  type Config,
  Context,
  type Effect,
  type Layer,
  type Schema,
} from "effect";
import type { SealedStateTokenError } from "../../shared/sealed-state-error";
import type { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import type { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import type { CustomerReservationHistoryWithAccessService } from "../account/backend/customer-reservation-history-with-access.service";
import type { ReservationInvoicePdfService } from "../accounting/backend/reservation-invoice-pdf.service";
import type { CheckoutPaymentPageService } from "../checkout/backend/checkout/checkout-payment-page.service";
import type { CheckoutPaymentRetryService } from "../checkout/backend/checkout/checkout-payment-retry.service";
import type { CheckoutStatusService } from "../checkout/backend/checkout/checkout-status.service";
import type { ReservationAccessService } from "../reservation/backend/reservation-access.service";
import type { ReservationAuthorizationService } from "../reservation/backend/reservation-authorization.service";
import type { WorkspaceReservationDetailsMalformedError } from "../reservation/backend/stored-reservation-details";
import type { addAuthorizedReservationInvitees } from "../reservation-invitees/backend/add-reservation-invitees";
import type { resendAuthorizedReservationInvitation } from "../reservation-invitees/backend/resend-reservation-invitation";
import type { WithdrawalRepository } from "../withdrawal/backend/withdrawal.repository";
import type { WithdrawalService } from "../withdrawal/backend/withdrawal.service";
import type { WithdrawalReleaseGate } from "../withdrawal/backend/withdrawal-release-gate";
import type { CustomerInvitedReservationsService } from "./customer-invited-reservations.service";

/** A reservation Layer's failure to build, answered as the service being unavailable. */
export type CustomerReservationLayerError =
  | Config.ConfigError
  | GoogleCalendarConfigError
  | Schema.SchemaError
  | SealedStateTokenError;

/** Who may see an order, as the request's authentication decides it. */
type Authorization = Layer.Layer<
  ReservationAuthorizationService,
  CustomerReservationLayerError
>;

/** What resending an invitation needs besides the request's authorization. */
type InvitationResendServices = Exclude<
  Effect.Services<ReturnType<typeof resendAuthorizedReservationInvitation>>,
  ReservationAuthorizationService
>;

/** What adding invitees needs besides the request's authorization. */
type InvitationAddServices = Exclude<
  Effect.Services<ReturnType<typeof addAuthorizedReservationInvitees>>,
  ReservationAuthorizationService
>;

/**
 * The reservation services' Layers. Those that read the signed-in account
 * require the authentication the session middleware read the request
 * through, which the handlers provide. The Next app provides them from its
 * own wiring and the API container from `CustomerReservationContainerLayers`.
 */
export type CustomerReservationServiceLayers = {
  /** The original checkout locale for a customer-authorized reservation. */
  readonly orderLocale: (
    orderId: WorkspaceReservationId
  ) => Effect.Effect<
    string | null,
    EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
  >;
  /** The account's standing, whose stored link the history peeks. */
  readonly currentAccount: Layer.Layer<
    CurrentCustomerAccount,
    CustomerReservationLayerError,
    CustomerAuthentication
  >;
  /**
   * The reservation history, with today's door codes shown to whom
   * `authorization` lets see them.
   */
  readonly history: (
    authorization: Authorization
  ) => Layer.Layer<
    CustomerReservationHistoryWithAccessService,
    CustomerReservationLayerError
  >;
  /** Who may see an order, decided for the account the request reads. */
  readonly authorization: Layer.Layer<
    ReservationAuthorizationService,
    CustomerReservationLayerError,
    CustomerAuthentication
  >;
  /** Reservations the account was invited to, with codes `access` shows. */
  readonly invitedReservations: <E, AccountError>(
    access: Layer.Layer<ReservationAccessService, E>,
    account: Layer.Layer<CurrentCustomerAccount, AccountError>
  ) => Layer.Layer<
    CustomerInvitedReservationsService,
    E | AccountError | CustomerReservationLayerError
  >;
  readonly invitationResend: Layer.Layer<
    InvitationResendServices,
    CustomerReservationLayerError
  >;
  readonly invitationAdd: Layer.Layer<
    InvitationAddServices,
    CustomerReservationLayerError
  >;
  /** Order statuses, refreshed as the status page refreshes them. */
  readonly checkoutStatus: Layer.Layer<
    CheckoutStatusService,
    CustomerReservationLayerError
  >;
  /** Unpaid payment pages, opened again for whom `authorization` lets. */
  readonly paymentPage: (
    authorization: Authorization
  ) => Layer.Layer<CheckoutPaymentPageService, CustomerReservationLayerError>;
  /**
   * Payment retries, for orders `authorization` lets a customer retry,
   * priced for the customer the request's authentication reads.
   */
  readonly paymentRetry: (
    authorization: Authorization
  ) => Layer.Layer<
    CheckoutPaymentRetryService,
    CustomerReservationLayerError,
    CustomerAuthentication
  >;
  /** Door codes, shown to whom `authorization` lets see them. */
  readonly access: (
    authorization: Authorization
  ) => Layer.Layer<ReservationAccessService, CustomerReservationLayerError>;
  /**
   * The online withdrawal service with its release gate, both decided for
   * the request, over the session's authentication.
   */
  readonly withdrawals: Layer.Layer<
    WithdrawalService | WithdrawalReleaseGate,
    CustomerReservationLayerError,
    CustomerAuthentication
  >;
  /** Recorded withdrawals, which an order's status carries. */
  readonly withdrawalRecords: Layer.Layer<
    WithdrawalRepository,
    CustomerReservationLayerError
  >;
  /** Issued invoices, shown to whom `authorization` lets see them. */
  readonly invoice: (
    authorization: Authorization
  ) => Layer.Layer<ReservationInvoicePdfService, CustomerReservationLayerError>;
};

/**
 * The reservation Layers each customer API request builds its operation
 * from, inside the request's context, as `CustomerAccountLayers` does for
 * the account.
 */
export class CustomerReservationLayers extends Context.Service<
  CustomerReservationLayers,
  CustomerReservationServiceLayers
>()("@deskohub-workspace/customer-api/CustomerReservationLayers") {}
