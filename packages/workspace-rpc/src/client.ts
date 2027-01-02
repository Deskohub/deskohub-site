import type { AdministrationCustomerSearchQuery } from "@deskohub/workspace-admin-api/customers";
import type { AdministrationInvoiceCreateInput } from "@deskohub/workspace-admin-api/invoices";
import {
  Cause,
  Context,
  Effect,
  Layer,
  Option,
  Predicate,
  Redacted,
  Schema,
  Stream,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { RpcClient, RpcClientError, RpcSerialization } from "effect/rpc";
import type {
  AccountAresLookupRequest,
  AccountLocalePreferenceRequest,
  AccountProfileCompletionRequest,
  AccountProfileUpdateRequest,
} from "./account";
import type {
  AccountAgentConsentRequest,
  AccountPageRequest,
  ReservationCheckoutAccountRequest,
} from "./account-page";
import type {
  GrantAdministratorRequest,
  RevokeAdministratorRequest,
} from "./admin-access/administrator-roster";
import type {
  ApproveCliAuthenticationRequest,
  DescribeCliApprovalRequest,
  RenameCliSessionRequest,
  RevokeCliSessionRequest,
} from "./admin-access/cli-sessions";
import type { CreateStandaloneAccessCodeRequest } from "./admin-access/standalone-access-codes";
import type { CampaignOperationRequest } from "./admin-campaigns";
import type {
  AdminCustomerExportRequest,
  AdminCustomerListRequest,
  AdminCustomerRequest,
  AdminCustomerReservationsRequest,
} from "./admin-customers";
import type {
  AdminDiscountCodeRequest,
  AdminDiscountCustomerRequest,
  AdminDiscountMutationRequest,
  AdminVoucherRequest,
} from "./admin-discounts";
import type {
  CreateReusableEmailRequest,
  EmailDraftPreviewRequest,
  ReusableEmailRequest,
  WriteReusableEmailRequest,
} from "./admin-emails";
import type {
  AdminInvoiceCancellationRequest,
  AdminInvoiceListRequest,
  AdminInvoicePartialCreditPdfRequest,
  AdminInvoicePartialCreditRequest,
  AdminInvoicePaymentRequest,
  AdminInvoicePreviewRequest,
  AdminInvoiceRequest,
} from "./admin-invoices";
import type {
  AdminCustomerPassesRequest,
  AdminPassChangeRequest,
  AdminPassListRequest,
  AdminPassRequest,
  AdminReservationPassLinksRequest,
} from "./admin-passes";
import type {
  FioManualRefundRequest,
  FioOrderMovementsRequest,
  FioSettlementQueueRequest,
  StaffOperationListRequest,
  StaffOperationRequest,
  StaffOrderListRequest,
  StaffOrderRequest,
} from "./admin-payments";
import type {
  AdminBookingListRequest,
  AdminBookingRequest,
  AdminReservationAccessMutationRequest,
  AdminReservationCancellationRequest,
  AdminReservationExportRequest,
  AdminReservationListRequest,
  AdminReservationLookupRequest,
  AdminReservationRequest,
  AdminReservationRestorationRequest,
} from "./admin-reservations";
import type { DotyposCustomerSourceRequest } from "./analytics-warehouse";
import type { AvatarCommitRequest } from "./avatar";
import { InvalidCallerHeaders } from "./caller";
import type { CapabilityExchange } from "./capabilities";
import type {
  ApplyCheckoutDiscountCodeRequest,
  CheckoutStatusPageRequest,
  ClearCheckoutDiscountCodeRequest,
  ContinueReservationPaymentRequest,
  MockPaymentCapability,
  MockPaymentDecision,
  NexiWebhookRequest,
  OpenPayStateRequest,
  PaymentReturnDestinationRequest,
  PreparePaymentRetryRequest,
  PreparePayStateRequest,
  RefreshReservationStatusRequest,
  SubmitReservationRequest,
} from "./checkout";
import type { ContactSubmissionRequest } from "./contact";
import {
  type CustomerInvoiceRequest,
  type CustomerPartialCreditRequest,
  correctiveDocumentFormatHeader,
  customerInvoiceRecordFormatHeader,
  extendedCustomerInvoiceRecordFormat,
  refundedAtCorrectiveDocumentFormat,
} from "./customer-invoices";
import type { HttpExchangeRequest } from "./edge-gateway";
import {
  type CampaignUnsubscribeToken,
  openPreferences,
  unsubscribeOneClick,
} from "./email-preferences";
import type {
  PostHogEmailWebhookRequest,
  ResendWebhookRequest,
} from "./email-webhooks";
import { BackendUnavailable } from "./errors";
import type { GalleryImagesRequest } from "./gallery";
import type {
  MarketingManagementRequest,
  MarketingPreferencesRequest,
  RecordDeviceAnalyticsConsentRequest,
  SaveAnalyticsPreferenceRequest,
  SaveMarketingPreferencesRequest,
  SilentAnalyticsGrantRequest,
} from "./legal";
import type { MobileManifestRequest, MobilePublishRequest } from "./mobile";
import type {
  CoworkBookingPassesRequest,
  EntryPackGiftInvitationRequest,
  PassOrderRequest,
  UnlimitedStartDatesRequest,
} from "./passes";
import type { PassCheckoutRequests } from "./passes-checkout";
import type { ReferralSummaryRequest } from "./referrals";
import type {
  ReservationAvailabilityQuery,
  ReservationMeetingDates,
  ReservationMeetingStarts,
  ReservationTableSlots,
} from "./reservation-availability";
import type {
  AddReservationInviteesRequest,
  ResendReservationInvitationRequest,
} from "./reservation-invitees";
import type {
  ReservationInvoiceManageRequest,
  ReservationInvoiceStateRequest,
} from "./reservation-invoice";
import type {
  ReservationAdvertisedPriceRequests,
  ReservationAdvertisement,
  ReservationPromotionPreview,
} from "./reservation-pricing";
import type {
  CheckoutSavedCardsRequest,
  RemoveSavedCardRequest,
  SettleSavedCardEnrollmentRequest,
  StartSavedCardEnrollmentRequest,
  StartSavedCardReplacementRequest,
  VerifySavedCardReplacementRequest,
} from "./saved-cards";
import { WorkspaceRpcSerialization } from "./serialization";
import type { WebMcpPrepareQuoteRequest } from "./web-mcp";
import type {
  WithdrawalQuoteRequest,
  WithdrawalRecordRequest,
} from "./withdrawals";
import { WorkspaceRpcs } from "./workspace-rpcs";

interface WorkspaceRpcProtocolOptions {
  readonly url: string;
  readonly path?: `/${string}`;
  readonly requestHeaders?: Readonly<Record<string, string>>;
  /** A successful response must prove these exact headers before decoding. */
  readonly expectedResponseHeaders?: Readonly<Record<string, string>>;
  readonly authorization: Effect.Effect<
    Redacted.Redacted<string>,
    BackendUnavailable
  >;
  readonly invalidateAuthorization: (
    rejectedToken: Redacted.Redacted<string>
  ) => Effect.Effect<void>;
}

const RetryAuthentication = Context.Reference<boolean>(
  "@deskohub/workspace-rpc/RetryAuthentication",
  { defaultValue: () => false }
);

const contentTypeOf = (response: HttpClientResponse.HttpClientResponse) => {
  const contentType = response.headers["content-type"];
  return contentType?.includes(",")
    ? undefined
    : contentType?.split(";", 1)[0]?.trim().toLowerCase();
};

const discardBody = (response: HttpClientResponse.HttpClientResponse) =>
  HttpClientResponse.toWeb(response).pipe(
    Option.match({
      onNone: () => Effect.void,
      onSome: (webResponse) =>
        Effect.tryPromise(
          () => webResponse.body?.cancel() ?? Promise.resolve()
        ).pipe(Effect.ignore),
    })
  );

export const layerWorkspaceRpcProtocol = (
  options: WorkspaceRpcProtocolOptions
) =>
  Layer.effect(RpcClient.Protocol)(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const { contentType } = yield* RpcSerialization.RpcSerialization;
      const url = `${options.url.replace(/\/+$/, "")}${options.path ?? "/rpc"}`;
      const expectedHeaders = Object.entries(
        options.expectedResponseHeaders ?? {}
      );

      const send = (
        request: HttpClientRequest.HttpClientRequest,
        canRetry: boolean
      ): Effect.Effect<
        HttpClientResponse.HttpClientResponse,
        HttpClientError.HttpClientError
      > =>
        Effect.Do.pipe(
          Effect.bind("token", () =>
            options.authorization.pipe(
              Effect.mapError(
                (cause) =>
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({
                      request,
                      cause,
                    }),
                  })
              )
            )
          ),
          Effect.bind("fetchOptions", () =>
            Effect.serviceOption(FetchHttpClient.RequestInit)
          ),
          Effect.bind("response", ({ fetchOptions, token }) =>
            http
              .execute(
                HttpClientRequest.bearerToken(request, Redacted.value(token))
              )
              .pipe(
                Effect.provideService(FetchHttpClient.RequestInit, {
                  ...Option.getOrUndefined(fetchOptions),
                  redirect: "manual",
                })
              )
          ),
          Effect.bind("retryAuthentication", () => RetryAuthentication),
          Effect.let(
            "hasRpcContentType",
            ({ response }) => contentTypeOf(response) === contentType
          ),
          Effect.let(
            "successfulStatus",
            ({ response }) => response.status >= 200 && response.status < 300
          ),
          Effect.let("matchesExpectedHeaders", ({ response }) =>
            expectedHeaders.every(
              ([name, value]) => response.headers[name.toLowerCase()] === value
            )
          ),
          Effect.flatMap(
            ({
              hasRpcContentType,
              matchesExpectedHeaders,
              response,
              retryAuthentication,
              successfulStatus,
              token,
            }) => {
              if (
                successfulStatus &&
                hasRpcContentType &&
                matchesExpectedHeaders
              ) {
                return Effect.succeed(response);
              }

              const unauthorized = response.status === 401;
              const successFailureReason = hasRpcContentType
                ? "protocol"
                : "content-type";
              return Effect.suspend(() =>
                options.invalidateAuthorization(token)
              ).pipe(
                Effect.when(Effect.succeed(unauthorized)),
                Effect.andThen(discardBody(response)),
                Effect.flatMap(() =>
                  unauthorized && canRetry && retryAuthentication
                    ? send(request, false)
                    : Effect.fail(
                        new HttpClientError.HttpClientError({
                          reason: new HttpClientError.StatusCodeError({
                            request,
                            response,
                            cause: new BackendUnavailable({
                              reason: successfulStatus
                                ? successFailureReason
                                : "http-status",
                              status: response.status,
                            }),
                          }),
                        })
                      )
                )
              );
            }
          )
        );

      const client = HttpClient.makeWith<
        never,
        never,
        HttpClientError.HttpClientError,
        never
      >(
        (request) =>
          Effect.flatMap(request, (prepared) => send(prepared, true)),
        Effect.succeed
      ).pipe(
        HttpClient.mapRequest((request) =>
          HttpClientRequest.setUrl(
            HttpClientRequest.setHeaders(request, options.requestHeaders ?? {}),
            url
          )
        )
      );
      const protocol = yield* RpcClient.makeProtocolHttp(client);
      // Opening preferences issues a fresh token on each dispatch. Only the
      // idempotent one-click operation may replay after an HTTP auth failure.
      return {
        ...protocol,
        send: (clientId, request, transferables) =>
          protocol
            .send(clientId, request, transferables)
            .pipe(
              Effect.provideService(
                RetryAuthentication,
                request._tag === "Request" &&
                  request.tag === unsubscribeOneClick
              )
            ),
      };
    })
  ).pipe(Layer.provide(WorkspaceRpcSerialization));

const mapClientError = (
  error: RpcClientError.RpcClientError | InvalidCallerHeaders
): BackendUnavailable => {
  if (error instanceof InvalidCallerHeaders) {
    return new BackendUnavailable({ reason: "caller" });
  }
  if (error.reason._tag === "HttpError") {
    const cause = error.reason.cause;
    if (
      (cause instanceof HttpClientError.StatusCodeError ||
        cause instanceof HttpClientError.TransportError) &&
      cause.cause instanceof BackendUnavailable
    ) {
      return cause.cause;
    }
    return new BackendUnavailable({ reason: "transport" });
  }
  return new BackendUnavailable({ reason: "protocol" });
};

/** How Effect's RPC server answers a method it doesn't have. */
const isUnknownMethod = (reason: Cause.Reason<unknown>) =>
  Cause.isDieReason(reason) &&
  Predicate.isString(reason.defect) &&
  reason.defect.startsWith("Unknown request tag: ");

const withBackendFailures = <A, E, R>(
  effect: Effect.Effect<
    A,
    | BackendUnavailable
    | E
    | InvalidCallerHeaders
    | RpcClientError.RpcClientError,
    R
  >
): Effect.Effect<A, BackendUnavailable | E, R> =>
  effect.pipe(
    Effect.catchCause((cause) => {
      if (
        cause.reasons.length > 0 &&
        cause.reasons.every(
          (reason) =>
            Cause.isDieReason(reason) && Schema.isSchemaError(reason.defect)
        )
      ) {
        return Effect.fail(
          new BackendUnavailable({
            reason: "protocol",
            causeName: "SchemaError",
          })
        );
      }

      if (cause.reasons.length > 0 && cause.reasons.every(isUnknownMethod))
        return Effect.fail(new BackendUnavailable({ reason: "unsupported" }));

      // A remote defect can include tokens or other private data. Keep the
      // defect channel and retain any typed failures and interruptions.
      return Effect.failCause(
        Cause.fromReasons(
          cause.reasons.map((reason) => {
            if (Cause.isDieReason(reason)) {
              return Cause.makeDieReason(
                new Error("Unexpected Workspace RPC defect")
              );
            }
            if (Cause.isFailReason(reason)) {
              const { error } = reason;
              return Cause.makeFailReason(
                error instanceof RpcClientError.RpcClientError ||
                  error instanceof InvalidCallerHeaders
                  ? mapClientError(error)
                  : error
              );
            }
            return reason;
          })
        )
      );
    })
  );

export const makeWorkspaceRpcClient = () =>
  RpcClient.make(WorkspaceRpcs, { flatten: true }).pipe(
    Effect.map((client) => ({
      coworkBookingPasses: (payload: typeof CoworkBookingPassesRequest.Type) =>
        withBackendFailures(client("Passes.coworkBookingPasses", payload)),
      accountEntryPacks: () =>
        withBackendFailures(client("Passes.accountEntryPacks", {})),
      accountUnlimitedPasses: () =>
        withBackendFailures(client("Passes.accountUnlimitedPasses", {})),
      unlimitedPassStartDates: (
        payload: typeof UnlimitedStartDatesRequest.Type
      ) => withBackendFailures(client("Passes.unlimitedStartDates", payload)),
      resolveEntryPackGiftInvitation: (
        payload: typeof EntryPackGiftInvitationRequest.Type
      ) =>
        withBackendFailures(
          client("Passes.resolveEntryPackGiftInvitation", payload)
        ),
      entryPackGiftSignIn: (
        payload: typeof EntryPackGiftInvitationRequest.Type
      ) => withBackendFailures(client("Passes.entryPackGiftSignIn", payload)),
      resendEntryPackInvitation: (payload: typeof PassOrderRequest.Type) =>
        withBackendFailures(
          client("Passes.resendEntryPackInvitation", payload)
        ),
      cancelUnlimitedAutoRenewal: (payload: typeof PassOrderRequest.Type) =>
        withBackendFailures(
          client("Passes.cancelUnlimitedAutoRenewal", payload)
        ),
      readPassCheckoutPage: (
        payload: typeof PassCheckoutRequests.readPage.Type
      ) => withBackendFailures(client("PassesCheckout.readPage", payload)),
      beginEntryPackCheckout: (
        payload: typeof PassCheckoutRequests.beginEntryPack.Type
      ) =>
        withBackendFailures(client("PassesCheckout.beginEntryPack", payload)),
      beginUnlimitedCheckout: (
        payload: typeof PassCheckoutRequests.beginUnlimited.Type
      ) =>
        withBackendFailures(client("PassesCheckout.beginUnlimited", payload)),
      repricePassCheckout: (
        payload: typeof PassCheckoutRequests.reprice.Type
      ) => withBackendFailures(client("PassesCheckout.reprice", payload)),
      payPassCheckout: (payload: typeof PassCheckoutRequests.pay.Type) =>
        withBackendFailures(client("PassesCheckout.pay", payload)),
      refreshPassPurchaseStatus: (payload: {
        readonly orderId: string;
        readonly viewer: "buyer" | "site";
        readonly provider: "nexi" | "mock" | "fallback";
        readonly includeRecordedWithdrawal?: true;
      }) =>
        withBackendFailures(
          client("PassesCheckout.refreshPurchaseStatus", payload)
        ),
      marketingPreferences: (
        payload: typeof MarketingPreferencesRequest.Type
      ) => withBackendFailures(client("Legal.marketingPreferences", payload)),
      saveMarketingPreferences: (
        payload: typeof SaveMarketingPreferencesRequest.Type
      ) =>
        withBackendFailures(client("Legal.saveMarketingPreferences", payload)),
      confirmMarketingManagement: (
        payload: typeof MarketingManagementRequest.Type
      ) =>
        withBackendFailures(
          client("Legal.confirmMarketingManagement", payload)
        ),
      clearMarketingManagement: (
        payload: typeof MarketingManagementRequest.Type
      ) =>
        withBackendFailures(client("Legal.clearMarketingManagement", payload)),
      analyticsPreference: () =>
        withBackendFailures(client("Legal.analyticsPreference", {})),
      saveAnalyticsPreference: (
        payload: typeof SaveAnalyticsPreferenceRequest.Type
      ) =>
        withBackendFailures(client("Legal.saveAnalyticsPreference", payload)),
      recordDeviceAnalyticsConsent: (
        payload: typeof RecordDeviceAnalyticsConsentRequest.Type
      ) =>
        withBackendFailures(
          client("Legal.recordDeviceAnalyticsConsent", payload)
        ),
      resolveSilentAnalyticsGrant: (
        payload: typeof SilentAnalyticsGrantRequest.Type
      ) =>
        withBackendFailures(
          client("Legal.resolveSilentAnalyticsGrant", payload)
        ),
      quoteWithdrawal: (payload: typeof WithdrawalQuoteRequest.Type) =>
        withBackendFailures(client("Withdrawals.quote", payload)),
      recordWithdrawal: (payload: typeof WithdrawalRecordRequest.Type) =>
        withBackendFailures(client("Withdrawals.record", payload)),
      updateAccountProfile: (
        payload: typeof AccountProfileUpdateRequest.Type
      ) => withBackendFailures(client("Account.updateProfile", payload)),
      completeAccountProfile: (
        payload: typeof AccountProfileCompletionRequest.Type
      ) => withBackendFailures(client("Account.completeProfile", payload)),
      updateAccountLocalePreference: (
        payload: typeof AccountLocalePreferenceRequest.Type
      ) =>
        withBackendFailures(client("Account.updateLocalePreference", payload)),
      lookupAresBusiness: (payload: typeof AccountAresLookupRequest.Type) =>
        withBackendFailures(client("Account.lookupAresBusiness", payload)),
      deleteAccount: () =>
        withBackendFailures(client("Account.deleteAccount", undefined)),
      currentAdministrationAccess: () =>
        withBackendFailures(client("AdminAccess.currentAccess", undefined)),
      listAdministrators: () =>
        withBackendFailures(
          client("AdminAccess.listAdministrators", undefined)
        ),
      grantAdministrator: (payload: typeof GrantAdministratorRequest.Type) =>
        withBackendFailures(client("AdminAccess.grantAdministrator", payload)),
      revokeAdministrator: (payload: typeof RevokeAdministratorRequest.Type) =>
        withBackendFailures(client("AdminAccess.revokeAdministrator", payload)),
      authorizeEmailImageUpload: () =>
        withBackendFailures(
          client("AdminEmails.authorizeImageUpload", undefined)
        ),
      runCampaignOperation: (payload: typeof CampaignOperationRequest.Type) =>
        withBackendFailures(client("AdminCampaigns.runOperation", payload)),
      listPublishedCampaignEmails: () =>
        withBackendFailures(
          client("AdminCampaigns.listPublishedEmails", undefined)
        ),
      listAudienceDiscountGroups: () =>
        withBackendFailures(
          client("AdminCampaigns.listDiscountGroups", undefined)
        ),
      listReusableEmails: () =>
        withBackendFailures(client("AdminEmails.listLibrary", undefined)),
      getReusableEmail: (payload: typeof ReusableEmailRequest.Type) =>
        withBackendFailures(client("AdminEmails.getReusableEmail", payload)),
      createReusableEmail: (payload: typeof CreateReusableEmailRequest.Type) =>
        withBackendFailures(client("AdminEmails.createReusableEmail", payload)),
      writeReusableEmail: (payload: typeof WriteReusableEmailRequest.Type) =>
        withBackendFailures(client("AdminEmails.writeReusableEmail", payload)),
      previewEmailDraft: (payload: typeof EmailDraftPreviewRequest.Type) =>
        withBackendFailures(client("AdminEmails.previewDraft", payload)),
      listStaffOrders: (payload: typeof StaffOrderListRequest.Type) =>
        withBackendFailures(client("AdminPayments.listOrders", payload)),
      loadStaffOrder: (payload: typeof StaffOrderRequest.Type) =>
        withBackendFailures(client("AdminPayments.loadOrder", payload)),
      listStaffOperations: (payload: typeof StaffOperationListRequest.Type) =>
        withBackendFailures(client("AdminPayments.listOperations", payload)),
      loadStaffOperation: (payload: typeof StaffOperationRequest.Type) =>
        withBackendFailures(client("AdminPayments.loadOperation", payload)),
      listFioOrderMovements: (payload: typeof FioOrderMovementsRequest.Type) =>
        withBackendFailures(
          client("AdminPayments.listFioOrderMovements", payload)
        ),
      listFioSettlementQueue: (
        payload: typeof FioSettlementQueueRequest.Type
      ) =>
        withBackendFailures(
          client("AdminPayments.listFioSettlementQueue", payload)
        ),
      recordFioManualRefund: (payload: typeof FioManualRefundRequest.Type) =>
        withBackendFailures(
          client("AdminPayments.recordFioManualRefund", payload)
        ),
      listAdministrationCustomers: (
        payload: typeof AdminCustomerListRequest.Type
      ) => withBackendFailures(client("AdminCustomers.listCustomers", payload)),
      searchAdministrationCustomers: (
        payload: typeof AdministrationCustomerSearchQuery.Type
      ) =>
        withBackendFailures(client("AdminCustomers.searchCustomers", payload)),
      getAdministrationCustomer: (payload: typeof AdminCustomerRequest.Type) =>
        withBackendFailures(client("AdminCustomers.getCustomer", payload)),
      getAdministrationCustomerActivity: (
        payload: typeof AdminCustomerRequest.Type
      ) =>
        withBackendFailures(
          client("AdminCustomers.getCustomerActivity", payload)
        ),
      getAdministrationCustomerReservationActivity: (
        payload: typeof AdminCustomerRequest.Type
      ) =>
        withBackendFailures(
          client("AdminCustomers.getCustomerReservationActivity", payload)
        ),
      listAdministrationCustomerReservations: (
        payload: typeof AdminCustomerReservationsRequest.Type
      ) =>
        withBackendFailures(
          client("AdminCustomers.listCustomerReservations", payload)
        ),
      exportAdministrationCustomers: (
        payload: typeof AdminCustomerExportRequest.Type
      ) =>
        withBackendFailures(client("AdminCustomers.exportCustomers", payload)),
      getAdministrationOverview: () =>
        withBackendFailures(client("AdminReservations.getOverview", undefined)),
      getAdministrationReservationOverview: () =>
        withBackendFailures(
          client("AdminReservations.getReservationOverview", undefined)
        ),
      countAdministrationReservationsNeedingAttention: () =>
        withBackendFailures(
          client(
            "AdminReservations.countReservationsNeedingAttention",
            undefined
          )
        ),
      countAdministrationReservationsNeedingRefund: () =>
        withBackendFailures(
          client("AdminReservations.countReservationsNeedingRefund", undefined)
        ),
      getAdministrationReservationActivity: () =>
        withBackendFailures(
          client("AdminReservations.getReservationActivity", undefined)
        ),
      listAdministrationReservations: (
        payload: typeof AdminReservationListRequest.Type
      ) =>
        withBackendFailures(
          client("AdminReservations.listReservations", payload)
        ),
      exportAdministrationReservations: (
        payload: typeof AdminReservationExportRequest.Type
      ) =>
        withBackendFailures(
          client("AdminReservations.exportReservations", payload)
        ),
      getAdministrationReservation: (
        payload: typeof AdminReservationRequest.Type
      ) =>
        withBackendFailures(
          client("AdminReservations.getReservation", payload)
        ),
      getAdministrationReservationProduct: (
        payload: typeof AdminReservationRequest.Type
      ) =>
        withBackendFailures(
          client("AdminReservations.getReservationProduct", payload)
        ),
      findAdministrationReservationId: (
        payload: typeof AdminReservationLookupRequest.Type
      ) =>
        withBackendFailures(
          client("AdminReservations.findReservationId", payload)
        ),
      listAdministrationBookings: (
        payload: typeof AdminBookingListRequest.Type
      ) =>
        withBackendFailures(client("AdminReservations.listBookings", payload)),
      getAdministrationBooking: (payload: typeof AdminBookingRequest.Type) =>
        withBackendFailures(client("AdminReservations.getBooking", payload)),
      getAdministrationBookingBreadcrumb: (
        payload: typeof AdminBookingRequest.Type
      ) =>
        withBackendFailures(
          client("AdminReservations.getBookingBreadcrumb", payload)
        ),
      cancelAdministrationReservation: (
        payload: typeof AdminReservationCancellationRequest.Type
      ) =>
        withBackendFailures(
          client("AdminReservations.cancelReservation", payload)
        ),
      restoreAdministrationReservation: (
        payload: typeof AdminReservationRestorationRequest.Type
      ) =>
        withBackendFailures(
          client("AdminReservations.restoreReservation", payload)
        ),
      settleAdministrationReservationWithdrawal: (
        payload: typeof AdminReservationRequest.Type
      ) =>
        withBackendFailures(
          client("AdminReservations.settleWithdrawal", payload)
        ),
      mutateAdministrationReservationAccess: (
        payload: typeof AdminReservationAccessMutationRequest.Type
      ) =>
        withBackendFailures(client("AdminReservations.mutateAccess", payload)),
      administrationPassesOpen: () =>
        withBackendFailures(client("AdminPasses.getAvailability", undefined)),
      listAdministrationPasses: (payload: typeof AdminPassListRequest.Type) =>
        withBackendFailures(client("AdminPasses.listPasses", payload)),
      getAdministrationPass: (payload: typeof AdminPassRequest.Type) =>
        withBackendFailures(client("AdminPasses.getPass", payload)),
      listAdministrationCustomerPasses: (
        payload: typeof AdminCustomerPassesRequest.Type
      ) =>
        withBackendFailures(client("AdminPasses.listCustomerPasses", payload)),
      listAdministrationReservationPassLinks: (
        payload: typeof AdminReservationPassLinksRequest.Type
      ) =>
        withBackendFailures(
          client("AdminPasses.listReservationPassLinks", payload)
        ),
      changeAdministrationPass: (payload: typeof AdminPassChangeRequest.Type) =>
        withBackendFailures(client("AdminPasses.changePass", payload)),
      listAdministrationHeldPassChanges: () =>
        withBackendFailures(client("AdminPasses.listHeldChanges", undefined)),
      listAdministrationUnreleasedPasses: () =>
        withBackendFailures(client("AdminPasses.listUnreleased", undefined)),
      listAdministrationHeldPassWithdrawals: () =>
        withBackendFailures(
          client("AdminPasses.listHeldWithdrawals", undefined)
        ),
      retryAdministrationPassWithdrawal: (
        payload: typeof AdminPassRequest.Type
      ) => withBackendFailures(client("AdminPasses.retryWithdrawal", payload)),
      getAdministrationDiscountDashboard: () =>
        withBackendFailures(client("AdminDiscounts.dashboard", {})),
      getAdministrationDiscountCodesPage: () =>
        withBackendFailures(client("AdminDiscounts.codesPage", {})),
      getAdministrationDiscountSalesPage: () =>
        withBackendFailures(client("AdminDiscounts.salesPage", {})),
      getAdministrationDiscountVouchersPage: () =>
        withBackendFailures(client("AdminDiscounts.vouchersPage", {})),
      getAdministrationDiscountCode: (
        payload: typeof AdminDiscountCodeRequest.Type
      ) => withBackendFailures(client("AdminDiscounts.getCode", payload)),
      getAdministrationVoucher: (payload: typeof AdminVoucherRequest.Type) =>
        withBackendFailures(client("AdminDiscounts.getVoucher", payload)),
      getAdministrationCustomerCodeCreation: (
        payload: typeof AdminDiscountCustomerRequest.Type
      ) =>
        withBackendFailures(
          client("AdminDiscounts.customerCodeCreation", payload)
        ),
      getAdministrationCustomerVoucherCreation: (
        payload: typeof AdminDiscountCustomerRequest.Type
      ) =>
        withBackendFailures(
          client("AdminDiscounts.customerVoucherCreation", payload)
        ),
      getAdministrationCustomerDiscountSections: (
        payload: typeof AdminDiscountCustomerRequest.Type
      ) =>
        withBackendFailures(client("AdminDiscounts.customerSections", payload)),
      mutateAdministrationDiscounts: (
        payload: typeof AdminDiscountMutationRequest.Type
      ) => withBackendFailures(client("AdminDiscounts.mutate", payload)),
      getAdministrationInvoiceCreationDefaults: () =>
        withBackendFailures(
          client("AdminInvoices.getInvoiceCreationDefaults", undefined)
        ),
      listAdministrationInvoices: (
        payload: typeof AdminInvoiceListRequest.Type
      ) => withBackendFailures(client("AdminInvoices.listInvoices", payload)),
      getAdministrationInvoice: (payload: typeof AdminInvoiceRequest.Type) =>
        withBackendFailures(client("AdminInvoices.getInvoice", payload)),
      getAdministrationInvoiceBreadcrumb: (
        payload: typeof AdminInvoiceRequest.Type
      ) =>
        withBackendFailures(
          client("AdminInvoices.getInvoiceBreadcrumb", payload)
        ),
      getAdministrationInvoicePdf: (payload: typeof AdminInvoiceRequest.Type) =>
        withBackendFailures(client("AdminInvoices.getInvoicePdf", payload)),
      getAdministrationInvoiceCorrectiveDocumentPdf: (
        payload: typeof AdminInvoiceRequest.Type
      ) =>
        withBackendFailures(
          client("AdminInvoices.getInvoiceCorrectiveDocumentPdf", payload)
        ),
      getAdministrationInvoicePartialCreditPdf: (
        payload: typeof AdminInvoicePartialCreditPdfRequest.Type
      ) =>
        withBackendFailures(
          client("AdminInvoices.getInvoicePartialCreditPdf", payload)
        ),
      creditAdministrationInvoice: (
        payload: typeof AdminInvoicePartialCreditRequest.Type
      ) => withBackendFailures(client("AdminInvoices.creditInvoice", payload)),
      getAdministrationInvoicePreviewPdf: (
        payload: typeof AdminInvoicePreviewRequest.Type
      ) =>
        withBackendFailures(
          client("AdminInvoices.getInvoicePreviewPdf", payload)
        ),
      previewAdministrationInvoice: (
        payload: typeof AdministrationInvoiceCreateInput.Type
      ) => withBackendFailures(client("AdminInvoices.previewInvoice", payload)),
      createAdministrationInvoice: (
        payload: typeof AdministrationInvoiceCreateInput.Type
      ) => withBackendFailures(client("AdminInvoices.createInvoice", payload)),
      searchAdministrationInvoiceCustomers: (
        payload: typeof AdministrationCustomerSearchQuery.Type
      ) =>
        withBackendFailures(
          client("AdminInvoices.searchInvoiceCustomers", payload)
        ),
      resendAdministrationInvoice: (payload: typeof AdminInvoiceRequest.Type) =>
        withBackendFailures(client("AdminInvoices.resendInvoice", payload)),
      previewAdministrationInvoiceCancellation: (
        payload: typeof AdminInvoiceRequest.Type
      ) =>
        withBackendFailures(
          client("AdminInvoices.previewInvoiceCancellation", payload)
        ),
      cancelAdministrationInvoice: (
        payload: typeof AdminInvoiceCancellationRequest.Type
      ) => withBackendFailures(client("AdminInvoices.cancelInvoice", payload)),
      archiveAdministrationInvoice: (
        payload: typeof AdminInvoiceRequest.Type
      ) => withBackendFailures(client("AdminInvoices.archiveInvoice", payload)),
      markAdministrationInvoicePaid: (
        payload: typeof AdminInvoicePaymentRequest.Type
      ) =>
        withBackendFailures(client("AdminInvoices.markInvoicePaid", payload)),
      accountCustomerLink: () =>
        withBackendFailures(client("Account.customerLink", undefined)),
      accountSavedLocalePreference: () =>
        withBackendFailures(client("Account.savedLocalePreference", undefined)),
      reservationCheckoutAccount: (
        payload: typeof ReservationCheckoutAccountRequest.Type
      ) => withBackendFailures(client("Account.reservationCheckout", payload)),
      accountPage: (payload: typeof AccountPageRequest.Type) =>
        withBackendFailures(client("Account.page", payload)),
      accountAgentSession: () =>
        withBackendFailures(client("Account.agentSession", undefined)),
      accountAgentConsent: (payload: typeof AccountAgentConsentRequest.Type) =>
        withBackendFailures(client("Account.agentConsent", payload)),
      accountStoredProfile: () =>
        withBackendFailures(client("Account.storedProfile", undefined)),
      accountIsSignedIn: () =>
        withBackendFailures(client("Account.isSignedIn", undefined)),
      describeCliApproval: (payload: typeof DescribeCliApprovalRequest.Type) =>
        withBackendFailures(client("AdminCli.describeApproval", payload)),
      approveCliAuthentication: (
        payload: typeof ApproveCliAuthenticationRequest.Type
      ) =>
        withBackendFailures(client("AdminCli.approveAuthentication", payload)),
      listCliSessions: () =>
        withBackendFailures(client("AdminCli.listSessions", undefined)),
      revokeCliSession: (payload: typeof RevokeCliSessionRequest.Type) =>
        withBackendFailures(client("AdminCli.revokeSession", payload)),
      renameCliSession: (payload: typeof RenameCliSessionRequest.Type) =>
        withBackendFailures(client("AdminCli.renameSession", payload)),
      prepareAvatarUpload: () =>
        withBackendFailures(client("Avatar.prepareUpload", {})),
      commitAvatarUpload: (payload: typeof AvatarCommitRequest.Type) =>
        withBackendFailures(client("Avatar.commitUpload", payload)),
      removeAvatar: () => withBackendFailures(client("Avatar.remove", {})),
      savedCards: () =>
        withBackendFailures(client("SavedCards.list", undefined)),
      startSavedCardEnrollment: (
        payload: typeof StartSavedCardEnrollmentRequest.Type
      ) => withBackendFailures(client("SavedCards.startEnrollment", payload)),
      startSavedCardReplacement: (
        payload: typeof StartSavedCardReplacementRequest.Type
      ) => withBackendFailures(client("SavedCards.startReplacement", payload)),
      verifySavedCardReplacement: (
        payload: typeof VerifySavedCardReplacementRequest.Type
      ) => withBackendFailures(client("SavedCards.verifyReplacement", payload)),
      settleSavedCardEnrollment: (
        payload: typeof SettleSavedCardEnrollmentRequest.Type
      ) => withBackendFailures(client("SavedCards.settleEnrollment", payload)),
      removeSavedCard: (payload: typeof RemoveSavedCardRequest.Type) =>
        withBackendFailures(client("SavedCards.remove", payload)),
      checkoutSavedCards: (payload: typeof CheckoutSavedCardsRequest.Type) =>
        withBackendFailures(client("SavedCards.checkoutCards", payload)),
      referralAccountSummary: (payload: typeof ReferralSummaryRequest.Type) =>
        withBackendFailures(client("Referrals.accountSummary", payload)),
      acknowledgeSignupReferralNotice: () =>
        withBackendFailures(client("Referrals.acknowledgeSignupNotice", {})),
      preparePayState: (payload: typeof PreparePayStateRequest.Type) =>
        withBackendFailures(client("Checkout.preparePayState", payload)),
      openPayState: (payload: typeof OpenPayStateRequest.Type) =>
        withBackendFailures(client("Checkout.openPayState", payload)),
      reissuePayState: (payload: typeof OpenPayStateRequest.Type) =>
        withBackendFailures(client("Checkout.reissuePayState", payload)),
      applyDiscountCode: (
        payload: typeof ApplyCheckoutDiscountCodeRequest.Type
      ) => withBackendFailures(client("Checkout.applyDiscountCode", payload)),
      clearDiscountCode: (
        payload: typeof ClearCheckoutDiscountCodeRequest.Type
      ) => withBackendFailures(client("Checkout.clearDiscountCode", payload)),
      submitReservation: (payload: typeof SubmitReservationRequest.Type) =>
        withBackendFailures(client("Checkout.submitReservation", payload)),
      continueReservationPayment: (
        payload: typeof ContinueReservationPaymentRequest.Type
      ) =>
        withBackendFailures(
          client("Checkout.continueReservationPayment", payload)
        ),
      preparePaymentRetry: (payload: typeof PreparePaymentRetryRequest.Type) =>
        withBackendFailures(client("Checkout.preparePaymentRetry", payload)),
      receiveResend: (payload: typeof ResendWebhookRequest.Type) =>
        withBackendFailures(client("EmailWebhooks.receiveResend", payload)),
      receivePostHog: (payload: typeof PostHogEmailWebhookRequest.Type) =>
        withBackendFailures(client("EmailWebhooks.receivePostHog", payload)),
      authorizeMockPayment: (payload: typeof MockPaymentCapability.Type) =>
        withBackendFailures(client("Checkout.authorizeMockPayment", payload)),
      decideMockPayment: (payload: typeof MockPaymentDecision.Type) =>
        withBackendFailures(client("Checkout.decideMockPayment", payload)),
      processMockPaymentWebhook: (payload: typeof NexiWebhookRequest.Type) =>
        withBackendFailures(
          client("Checkout.processMockPaymentWebhook", payload)
        ),
      processNexiWebhook: (payload: typeof NexiWebhookRequest.Type) =>
        withBackendFailures(client("Checkout.processNexiWebhook", payload)),
      reopenPaymentPage: (payload: {
        readonly orderId: string;
        readonly mockPayments?: true;
      }) => withBackendFailures(client("Checkout.reopenPaymentPage", payload)),
      createStandaloneAccessCode: (
        payload: typeof CreateStandaloneAccessCodeRequest.Type
      ) =>
        withBackendFailures(
          client("AdminAccess.createStandaloneAccessCode", payload)
        ),
      checkoutStatusPage: (payload: typeof CheckoutStatusPageRequest.Type) =>
        withBackendFailures(client("Checkout.statusPage", payload)),
      refreshReservationStatus: (
        payload: typeof RefreshReservationStatusRequest.Type
      ) =>
        withBackendFailures(
          client("Checkout.refreshReservationStatus", payload)
        ),
      paymentReturnDestination: (
        payload: typeof PaymentReturnDestinationRequest.Type
      ) =>
        withBackendFailures(
          client("Checkout.paymentReturnDestination", payload)
        ),
      addReservationInvitees: (
        payload: typeof AddReservationInviteesRequest.Type
      ) => withBackendFailures(client("ReservationInvitees.add", payload)),
      resendReservationInvitation: (
        payload: typeof ResendReservationInvitationRequest.Type
      ) => withBackendFailures(client("ReservationInvitees.resend", payload)),
      reservationAccessState: (payload: { readonly orderId: string }) =>
        withBackendFailures(client("ReservationAccess.state", payload)),
      unlimitedAccessState: (payload: { readonly orderId: string }) =>
        withBackendFailures(
          client("ReservationAccess.unlimitedState", payload)
        ),
      accountDataExportAvailability: () =>
        withBackendFailures(
          client("AccountDataExport.availability", undefined)
        ),
      accountDataExport: () =>
        withBackendFailures(client("AccountDataExport.snapshot", undefined)),
      customerInvoices: () =>
        withBackendFailures(
          client("CustomerInvoices.list", undefined, {
            headers: {
              [customerInvoiceRecordFormatHeader]:
                extendedCustomerInvoiceRecordFormat,
            },
          })
        ),
      customerInvoice: (payload: typeof CustomerInvoiceRequest.Type) =>
        withBackendFailures(
          client("CustomerInvoices.invoice", payload, {
            headers: {
              [customerInvoiceRecordFormatHeader]:
                extendedCustomerInvoiceRecordFormat,
            },
          })
        ),
      customerCorrectiveDocument: (
        payload: typeof CustomerInvoiceRequest.Type
      ) =>
        withBackendFailures(
          client("CustomerInvoices.correctiveDocument", payload, {
            headers: {
              [customerInvoiceRecordFormatHeader]:
                extendedCustomerInvoiceRecordFormat,
              [correctiveDocumentFormatHeader]:
                refundedAtCorrectiveDocumentFormat,
            },
          })
        ),
      customerPartialCreditDocument: (
        payload: typeof CustomerPartialCreditRequest.Type
      ) =>
        withBackendFailures(
          client("CustomerInvoices.partialCreditDocument", payload, {
            headers: {
              [correctiveDocumentFormatHeader]:
                refundedAtCorrectiveDocumentFormat,
            },
          })
        ),
      reservationInvoiceState: (
        payload: typeof ReservationInvoiceStateRequest.Type
      ) => withBackendFailures(client("ReservationInvoice.state", payload)),
      manageReservationInvoice: (
        payload: typeof ReservationInvoiceManageRequest.Type
      ) => withBackendFailures(client("ReservationInvoice.manage", payload)),
      submitContact: (payload: typeof ContactSubmissionRequest.Type) =>
        withBackendFailures(client("Contact.submit", payload)),
      reservationAvailability: (
        payload: typeof ReservationAvailabilityQuery.Type
      ) =>
        withBackendFailures(client("ReservationAvailability.query", payload)),
      meetingRoomStartTimes: (payload: typeof ReservationMeetingStarts.Type) =>
        withBackendFailures(
          client("ReservationAvailability.meetingStartTimes", payload)
        ),
      tableSlots: (payload: typeof ReservationTableSlots.Type) =>
        withBackendFailures(
          client("ReservationAvailability.tableSlots", payload)
        ),
      meetingRoomUnavailableDates: (
        payload: typeof ReservationMeetingDates.Type
      ) =>
        withBackendFailures(
          client("ReservationAvailability.meetingDates", payload)
        ),
      latestAndroidRelease: () =>
        withBackendFailures(client("Mobile.latestAndroidRelease", undefined)),
      androidReleaseVersions: () =>
        withBackendFailures(client("Mobile.androidReleaseVersions", undefined)),
      androidRelease: (versionName: string) =>
        withBackendFailures(client("Mobile.androidRelease", { versionName })),
      mobileManifest: (payload: typeof MobileManifestRequest.Type) =>
        withBackendFailures(client("Mobile.manifest", payload)),
      publishMobileUpdate: (payload: typeof MobilePublishRequest.Type) =>
        withBackendFailures(client("Mobile.publish", payload)),
      galleryImages: (payload: typeof GalleryImagesRequest.Type) =>
        withBackendFailures(client("Gallery.images", payload)),
      webMcpPrepareQuote: (payload: typeof WebMcpPrepareQuoteRequest.Type) =>
        withBackendFailures(client("WebMcp.prepareQuote", payload)),
      dotyposCustomerSource: (
        payload: typeof DotyposCustomerSourceRequest.Type
      ) =>
        withBackendFailures(
          client("AnalyticsWarehouse.dotyposCustomers", payload)
        ),
      reservationTables: () =>
        withBackendFailures(
          client("ReservationAvailability.tables", undefined)
        ),
      activeReservations: (payload: {
        readonly startsAt: string;
        readonly endsAt: string;
      }) =>
        withBackendFailures(
          client("ReservationAvailability.activeReservations", payload)
        ),
      calendarLimitations: (payload: {
        readonly from: string;
        readonly to: string;
      }) =>
        withBackendFailures(
          client("ReservationAvailability.calendarLimitations", payload)
        ),
      officeSeatCapacity: () =>
        withBackendFailures(
          client("ReservationAvailability.officeSeatCapacity", undefined)
        ),
      faqOccupancy: () =>
        withBackendFailures(
          client("ReservationAvailability.faqOccupancy", undefined)
        ),
      advertisedDiscountQuote: (
        payload: typeof ReservationAdvertisement.Type
      ) =>
        withBackendFailures(
          client("ReservationPricing.advertisement", payload)
        ),
      previewDiscountCode: (payload: typeof ReservationPromotionPreview.Type) =>
        withBackendFailures(client("ReservationPricing.previewCode", payload)),
      calendarSales: (payload: { readonly bookingDate: string }) =>
        withBackendFailures(
          client("ReservationPricing.calendarSales", payload)
        ),
      calendarDefinitions: (payload: { readonly ids: readonly string[] }) =>
        withBackendFailures(
          client("ReservationPricing.calendarDefinitions", payload)
        ),
      calendarDiscounts: (payload: { readonly bookingDate: string }) =>
        withBackendFailures(
          client("ReservationPricing.calendarDiscounts", payload)
        ),
      advertisedPrices: (
        payload: typeof ReservationAdvertisedPriceRequests.Type
      ) =>
        withBackendFailures(
          client("ReservationPricing.advertisedPrices", payload)
        ),
      forward: (payload: typeof HttpExchangeRequest.Type) =>
        withBackendFailures(client("EdgeGateway.forward", payload)),
      forwardStream: (payload: typeof HttpExchangeRequest.Type) =>
        client("EdgeGateway.forwardStream", payload).pipe(
          Stream.catchCause((cause) =>
            Stream.fromEffect(withBackendFailures(Effect.failCause(cause)))
          )
        ),
      exchange: (payload: typeof CapabilityExchange.Type) =>
        withBackendFailures(client("Capabilities.exchange", payload)),
      openPreferences: (payload: {
        readonly token: CampaignUnsubscribeToken;
      }) => withBackendFailures(client(openPreferences, payload)),
      unsubscribeOneClick: (payload: {
        readonly token: CampaignUnsubscribeToken;
      }) => withBackendFailures(client(unsubscribeOneClick, payload)),
    }))
  );
