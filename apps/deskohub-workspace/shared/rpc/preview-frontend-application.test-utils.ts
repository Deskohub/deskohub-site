import { expect } from "bun:test";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import {
  type BeginCustomerPassPurchase,
  type CreateCustomerCheckout,
  type CustomerInvoiceId,
  type CustomerReservationOrderId,
  customerApiClientHeader,
  customerApiPathPrefix,
  customerAvatarFileField,
  type SubmitCustomerCheckout,
  type SubmitCustomerPassPurchase,
} from "@deskohub/workspace-customer-api";
import {
  makeCustomerAuthApiClient,
  makeWorkspaceCustomerApiClientWithTeamTable,
} from "@deskohub/workspace-customer-api/client";
import { mobileAppVersionHeader } from "@deskohub/workspace-customer-api/mobile-version";
import { nativeAppOrigin } from "@deskohub/workspace-domain/features/account/native-app";
import type { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { installedRecordsFor } from "./preview-frontend-bootstrap.test-utils";
import type { PreviewAppRoutes } from "./preview-routes.test-utils";

const { firstPreviewPair, publishPreviewPair } = await import(
  new URL(
    "../../../../packages/workspace-infrastructure/src/preview/first-preview-publication.test-utils.mjs",
    import.meta.url
  ).href
);
const { migrationSample } = await import(
  new URL(
    "../../../../packages/workspace-infrastructure/src/preview/verify-preview-migration.test-utils.mjs",
    import.meta.url
  ).href
);

export async function installedPair() {
  const { original, sibling } = await publishPreviewPair(
    firstPreviewPair({ installed: true })
  );
  const mock = original.sandbox;
  const before = mock.writes.length;
  const first = migrationSample(
    original.publication.provisioned,
    original.pr,
    original.journal
  );
  const second = migrationSample(
    sibling.publication.provisioned,
    sibling.pr,
    sibling.journal
  );
  const firstVersion = first.run.record;
  const secondVersion = second.run.record;
  return {
    mock,
    before,
    first,
    second,
    firstVersion,
    secondVersion,
    records: installedRecordsFor(firstVersion, secondVersion),
    versions: [firstVersion.identity.version, secondVersion.identity.version],
    bindings: [
      firstVersion.runtime.frontend(),
      secondVersion.runtime.frontend(),
    ],
  };
}

type AppPlatform = "native" | "pwa";
type LocaleRequest = {
  readonly contract:
    | { readonly kind: "native" }
    | { readonly kind: "pwa"; readonly origin: string };
  readonly clientHeader?: false;
  readonly secFetchSite?: "cross-site";
};
type GuardOptions = {
  readonly origin?: string;
  readonly clientHeader?: false;
  readonly secFetchSite?: "cross-site";
};
type TransportSpec = {
  readonly surface: "customer-api" | "better-auth";
  readonly method: "GET" | "PUT" | "POST" | "DELETE";
  readonly pathname: string;
  readonly platform: AppPlatform;
  readonly origin?: string;
  readonly clientHeader?: false;
  readonly secFetchSite?: "cross-site";
  readonly onResponse?: (response: Response) => void;
};

// Exercise the mobile client's actual paths, request headers and response
// schemas. Only the device/browser transport runs in memory.
export const appAccount = (
  routes: PreviewAppRoutes,
  baseUrl: string,
  cookie?: string
) => {
  const transport = (spec: TransportSpec) =>
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const web = yield* HttpClientRequest.toWeb(request);
        const url = new URL(web.url);
        expect(url.origin).toBe(baseUrl);
        expect(url.pathname).toBe(spec.pathname);
        expect(web.method).toBe(spec.method);
        expect(web.headers.get(customerApiClientHeader.name)).toBe(
          customerApiClientHeader.value
        );
        if (spec.platform === "native" && spec.surface === "customer-api")
          web.headers.set(mobileAppVersionHeader, "1/1");
        if (cookie) web.headers.set("cookie", cookie);
        if (spec.platform === "pwa") {
          web.headers.set("sec-fetch-site", spec.secFetchSite ?? "same-origin");
          if (spec.origin) web.headers.set("origin", spec.origin);
        } else if (spec.surface === "better-auth") {
          web.headers.set("expo-origin", nativeAppOrigin);
        }
        // Only the explicit rejection checks remove the mandatory client header.
        if (spec.clientHeader === false)
          web.headers.delete(customerApiClientHeader.name);
        const result = yield* Effect.promise(() => routes[spec.surface](web));
        spec.onResponse?.(result);
        return HttpClientResponse.fromWeb(request, result);
      }).pipe(Effect.orDie)
    );

  const callCustomerApi = <A, E>(
    spec: Omit<TransportSpec, "surface">,
    use: (
      api: Effect.Success<
        ReturnType<typeof makeWorkspaceCustomerApiClientWithTeamTable>
      >
    ) => Effect.Effect<A, E>
  ) =>
    makeWorkspaceCustomerApiClientWithTeamTable({ baseUrl }).pipe(
      Effect.flatMap(use),
      Effect.provideService(
        HttpClient.HttpClient,
        transport({ ...spec, surface: "customer-api" })
      )
    );

  const downloadInvoicePdf = <E>(
    pathname: string,
    platform: AppPlatform,
    use: (
      api: Effect.Success<
        ReturnType<typeof makeWorkspaceCustomerApiClientWithTeamTable>
      >
    ) => Effect.Effect<Uint8Array, E>
  ) =>
    Effect.suspend(() => {
      let headers = new Headers();
      return callCustomerApi(
        {
          method: "GET",
          pathname,
          platform,
          onResponse: (response) => {
            headers = new Headers(response.headers);
          },
        },
        use
      ).pipe(Effect.map((bytes) => ({ bytes, headers })));
    });

  return {
    tableCalendar: (platform: AppPlatform, seats: number) =>
      callCustomerApi(
        {
          method: "GET",
          pathname: `${customerApiPathPrefix}/booking/team-table/availability`,
          platform,
        },
        (api) =>
          api.teamTable.getAvailability({ query: { seats }, headers: {} })
      ),
    tableSlots: (platform: AppPlatform, date: string, seats: number) =>
      callCustomerApi(
        {
          method: "GET",
          pathname: `${customerApiPathPrefix}/booking/team-table/slots`,
          platform,
        },
        (api) => api.teamTable.getSlots({ query: { date, seats }, headers: {} })
      ),
    passes: (platform: AppPlatform) =>
      callCustomerApi(
        {
          method: "GET",
          pathname: `${customerApiPathPrefix}/passes`,
          platform,
        },
        (api) => api.passes.listPasses({ query: { locale: "en-US" } })
      ),
    beginPass: (platform: AppPlatform, payload: BeginCustomerPassPurchase) =>
      callCustomerApi(
        {
          method: "POST",
          pathname: `${customerApiPathPrefix}/passes/purchases`,
          platform,
          ...(platform === "pwa" && { origin: baseUrl }),
        },
        (api) => api.passes.beginPassPurchase({ payload })
      ),
    submitPass: (
      platform: AppPlatform,
      orderId: BeginCustomerPassPurchase["orderId"],
      payload: SubmitCustomerPassPurchase
    ) =>
      callCustomerApi(
        {
          method: "POST",
          pathname: `${customerApiPathPrefix}/passes/purchases/${orderId}/payment`,
          platform,
          ...(platform === "pwa" && { origin: baseUrl }),
        },
        (api) => api.passes.submitPassPurchase({ params: { orderId }, payload })
      ),
    passStatus: (
      platform: AppPlatform,
      orderId: BeginCustomerPassPurchase["orderId"]
    ) =>
      callCustomerApi(
        {
          method: "GET",
          pathname: `${customerApiPathPrefix}/passes/purchases/${orderId}`,
          platform,
        },
        (api) =>
          api.passes.getPassPurchaseStatus({
            params: { orderId },
            query: { locale: "en-US" },
          })
      ),
    listInvoices: (
      platform: AppPlatform,
      locale?: SupportedLocale,
      options?: GuardOptions
    ) =>
      callCustomerApi(
        {
          method: "GET",
          pathname: `${customerApiPathPrefix}/invoices`,
          platform,
          ...(options?.origin && { origin: options.origin }),
          ...(options?.clientHeader === false && {
            clientHeader: false as const,
          }),
          ...(options?.secFetchSite && { secFetchSite: options.secFetchSite }),
        },
        (api) =>
          api.invoices.listInvoices({
            query: locale ? { locale } : {},
          })
      ),
    getInvoicePdf: (invoiceId: CustomerInvoiceId, platform: AppPlatform) =>
      downloadInvoicePdf(
        `${customerApiPathPrefix}/invoices/${invoiceId}/pdf`,
        platform,
        (api) => api.invoices.getInvoicePdf({ params: { invoiceId } })
      ),
    getCorrectiveDocumentPdf: (
      invoiceId: CustomerInvoiceId,
      platform: AppPlatform
    ) =>
      downloadInvoicePdf(
        `${customerApiPathPrefix}/invoices/${invoiceId}/corrective-document/pdf`,
        platform,
        (api) =>
          api.invoices.getCorrectiveDocumentPdf({ params: { invoiceId } })
      ),
    updateLocale: (locale: SupportedLocale, options: LocaleRequest) =>
      callCustomerApi(
        {
          method: "PUT",
          pathname: `${customerApiPathPrefix}/account/locale`,
          platform: options.contract.kind,
          ...(options.contract.kind === "pwa" && {
            origin: options.contract.origin,
          }),
          ...(options.clientHeader === false && {
            clientHeader: false as const,
          }),
          ...(options.secFetchSite && { secFetchSite: options.secFetchSite }),
        },
        (api) => api.account.updateLocale({ payload: { locale } })
      ),
    listOfferings: (platform: AppPlatform, locale: SupportedLocale) =>
      callCustomerApi(
        {
          method: "GET",
          pathname: `${customerApiPathPrefix}/booking/offerings`,
          platform,
        },
        (api) => api.booking.listOfferings({ query: { locale } })
      ),
    getOpenSpaceAvailability: (
      date: typeof plainDateStringSchema.Type,
      platform: AppPlatform
    ) =>
      callCustomerApi(
        {
          method: "GET",
          pathname: `${customerApiPathPrefix}/booking/availability`,
          platform,
        },
        (api) =>
          api.booking.getAvailability({
            query: {
              kind: "cowork",
              from: date,
              to: date,
              date,
              entryTier: "open-space",
            },
            headers: {},
          })
      ),
    getOpenSpaceQuote: (
      date: typeof plainDateStringSchema.Type,
      locale: SupportedLocale,
      platform: AppPlatform
    ) =>
      callCustomerApi(
        {
          method: "GET",
          pathname: `${customerApiPathPrefix}/booking/quote`,
          platform,
        },
        (api) =>
          api.booking.getQuote({
            query: {
              family: "cowork",
              tier: "open-space",
              date,
              coffee: "false",
              locale,
            },
          })
      ),
    createCheckout: (platform: AppPlatform, payload: CreateCustomerCheckout) =>
      callCustomerApi(
        {
          method: "POST",
          pathname: `${customerApiPathPrefix}/booking/checkouts`,
          platform,
          ...(platform === "pwa" && { origin: baseUrl }),
        },
        (api) => api.booking.createCheckout({ payload, headers: {} })
      ),
    submitCheckout: (
      platform: AppPlatform,
      payload: typeof SubmitCustomerCheckout.Type
    ) =>
      callCustomerApi(
        {
          method: "POST",
          pathname: `${customerApiPathPrefix}/booking/checkouts/submit`,
          platform,
          ...(platform === "pwa" && { origin: baseUrl }),
        },
        (api) => api.booking.submitCheckout({ payload, headers: {} })
      ),
    reopenPaymentPage: (
      orderId: CustomerReservationOrderId,
      platform: AppPlatform
    ) =>
      callCustomerApi(
        {
          method: "POST",
          pathname: `${customerApiPathPrefix}/reservations/${orderId}/payment-page`,
          platform,
          ...(platform === "pwa" && { origin: baseUrl }),
        },
        (api) =>
          api.reservations.reopenPaymentPage({
            params: { orderId },
            payload: {
              returnTarget: platform === "native" ? "native-app" : "web-app",
            },
          })
      ),
    retryPayment: (
      orderId: CustomerReservationOrderId,
      locale: SupportedLocale,
      platform: AppPlatform
    ) =>
      callCustomerApi(
        {
          method: "POST",
          pathname: `${customerApiPathPrefix}/reservations/${orderId}/payment-retry`,
          platform,
          ...(platform === "pwa" && { origin: baseUrl }),
        },
        (api) =>
          api.reservations.retryPayment({
            params: { orderId },
            payload: { locale },
          })
      ),
    withdrawalQuote: (
      orderId: CustomerReservationOrderId,
      locale: SupportedLocale,
      platform: AppPlatform
    ) =>
      callCustomerApi(
        {
          method: "GET",
          pathname: `${customerApiPathPrefix}/reservations/${orderId}/withdrawal`,
          platform,
        },
        (api) =>
          api.reservations.getWithdrawalQuote({
            params: { orderId },
            query: { locale },
          })
      ),
    withdraw: (
      orderId: CustomerReservationOrderId,
      locale: SupportedLocale,
      platform: AppPlatform,
      refundTermsKey: string
    ) =>
      callCustomerApi(
        {
          method: "POST",
          pathname: `${customerApiPathPrefix}/reservations/${orderId}/withdrawal`,
          platform,
          ...(platform === "pwa" && { origin: baseUrl }),
        },
        (api) =>
          api.reservations.withdrawFromReservation({
            params: { orderId },
            payload: { locale, refundTermsKey },
          })
      ),
    listReservations: (platform: AppPlatform, locale?: SupportedLocale) =>
      callCustomerApi(
        {
          method: "GET",
          pathname: `${customerApiPathPrefix}/reservations`,
          platform,
        },
        (api) =>
          api.reservations.listReservations({
            query: locale ? { locale } : {},
          })
      ),
    getReservationStatus: (
      orderId: CustomerReservationOrderId,
      platform: AppPlatform
    ) =>
      callCustomerApi(
        {
          method: "GET",
          pathname: `${customerApiPathPrefix}/reservations/${orderId}/status`,
          platform,
        },
        (api) => api.reservations.getReservationStatus({ params: { orderId } })
      ),
    account: (platform: AppPlatform) =>
      callCustomerApi(
        {
          method: "GET",
          pathname: `${customerApiPathPrefix}/account`,
          platform,
        },
        (api) => api.account.getAccount({ headers: {} })
      ),
    uploadAvatar: (platform: AppPlatform, file: File) => {
      const payload = new FormData();
      payload.append(customerAvatarFileField, file);
      return callCustomerApi(
        {
          method: "PUT",
          pathname: `${customerApiPathPrefix}/account/avatar`,
          platform,
          ...(platform === "pwa" && { origin: baseUrl }),
        },
        (api) => api.account.uploadAvatar({ payload })
      );
    },
    removeAvatar: (platform: AppPlatform) =>
      callCustomerApi(
        {
          method: "DELETE",
          pathname: `${customerApiPathPrefix}/account/avatar`,
          platform,
          ...(platform === "pwa" && { origin: baseUrl }),
        },
        (api) => api.account.removeAvatar()
      ),
    requestDeletion: (platform: AppPlatform) =>
      callCustomerApi(
        {
          method: "POST",
          pathname: `${customerApiPathPrefix}/account/deletion`,
          platform,
          ...(platform === "pwa" && { origin: baseUrl }),
        },
        (api) => api.account.requestDeletion({ payload: { confirmed: true } })
      ),
    recheckSession: (platform: AppPlatform) =>
      makeCustomerAuthApiClient({ baseUrl }).pipe(
        Effect.flatMap((api) => api.auth.getSession()),
        Effect.map((parsed) =>
          parsed === null
            ? null
            : {
                accountId: parsed.user.id,
                sessionUserId: parsed.session.userId,
                locale: parsed.user.locale ?? null,
              }
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          transport({
            surface: "better-auth",
            method: "GET",
            pathname: "/api/auth/get-session",
            platform,
          })
        )
      ),
  };
};
