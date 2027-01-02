import type { CloudinaryConfigError } from "@deskohub/cloudinary/errors";
import type { WorkspaceUrlConfigError } from "@deskohub/workspace-domain/shared/deployment/workspace-url";
import {
  type Config,
  Context,
  type Effect,
  type Layer,
  type Schema,
} from "effect";
import type { CustomerAccountDeletionEndpoint } from "../account/auth/delete-account-endpoint";
import type { AccountDataExportService } from "../account/backend/account-data-export.service";
import type { SavedPaymentMethodsReleaseGate } from "../account/backend/account-release-gates";
import type {
  AccountReleaseLayers,
  AccountServiceLayers,
} from "../account/backend/account-state-capabilities";
import type { AnalyticsPersonAnonymisation } from "../account/backend/analytics-person-anonymisation";
import type { CompanyLookupService } from "../account/backend/company-lookup.service";
import type { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import type { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import type { CustomerInvoiceService } from "../account/backend/customer-invoice.service";
import type { CustomerLocalePreference } from "../account/backend/customer-locale-preference.service";
import type {
  SavedCardError,
  SavedCardService,
} from "../account/backend/saved-card/saved-card.service";
import type { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import type { AnalyticsConsentLedger } from "../legal/backend/analytics-consent-ledger";
import type { MarketingPreferences } from "../legal/backend/marketing-preferences.service";
import type { PublishedMarketingConsentLedger } from "../legal/backend/published-marketing-consent-ledger";

/** How the avatar's image provider can fail to build: it isn't configured. */
type AvatarBuildError = CloudinaryConfigError | Config.ConfigError;

/**
 * The account services' Layers. The request's authentication is the one the
 * session middleware read through, so it isn't here.
 */
export type CustomerAccountServiceLayers = Omit<
  AccountServiceLayers<
    AvatarBuildError,
    Schema.SchemaError | Config.ConfigError,
    Config.ConfigError
  >,
  "authentication"
> & {
  /** Marketing preferences under the signed-in account's authority only. */
  readonly marketingPreferences: Layer.Layer<MarketingPreferences>;
  /** The consent ledger marketing preferences read and record through. */
  readonly consentLedger: Layer.Layer<PublishedMarketingConsentLedger>;
  /** Better Auth's delete-user endpoint. */
  readonly roleGrants: Layer.Layer<AccountRoleGrants>;
  readonly accountDeletion: Layer.Layer<CustomerAccountDeletionEndpoint>;
  /** The ledger of the account's analytics consent decisions. */
  readonly analyticsConsentLedger: Layer.Layer<AnalyticsConsentLedger>;
  /** The PostHog person anonymisation an analytics withdrawal requests. */
  readonly analyticsPersonAnonymisation: Layer.Layer<AnalyticsPersonAnonymisation>;
  /** The account's issued invoices, under the request's account standing. */
  readonly invoices: Layer.Layer<
    CustomerInvoiceService,
    never,
    CurrentCustomerAccount
  >;
  /** The registry's company lookup, under the request's account standing. */
  readonly companyLookup: Layer.Layer<
    CompanyLookupService,
    never,
    CurrentCustomerAccount
  >;
  /** The signed-in customer's card contracts and hosted enrollment service. */
  readonly savedCards: Layer.Layer<
    SavedCardService,
    Layer.Error<typeof SavedCardService.Default> | SavedCardError,
    CustomerAuthentication
  >;
  /** The account's locale preference, under the request's authentication. */
  readonly localePreference: Layer.Layer<
    CustomerLocalePreference,
    never,
    CustomerAuthentication
  >;
  /** The account's data archive, under the request's authentication. */
  readonly dataExport: Layer.Layer<
    AccountDataExportService,
    Schema.SchemaError | Config.ConfigError,
    CustomerAuthentication
  >;
};

/** What the account endpoints read from the deployment that serves them. */
export type CustomerAccountHost = {
  /**
   * Whether this deployment's clients upload avatars straight to the media
   * provider.
   */
  readonly avatarUploadsDirectly: Effect.Effect<boolean>;
  /** The origin the account's referral links point at. */
  readonly callbackOrigin: Effect.Effect<URL, WorkspaceUrlConfigError>;
  /**
   * Whether this deployment supports Nexi saved payment cards. Installed PR
   * previews have no Nexi card vault and answer false even when release
   * settings enable the feature.
   */
  readonly savedCardsSupported: Effect.Effect<boolean>;
};

interface ICustomerAccountLayers {
  readonly services: CustomerAccountServiceLayers;
  /** Fail-closed release decision shared by account and checkout handlers. */
  readonly savedPaymentMethodsRelease: Layer.Layer<SavedPaymentMethodsReleaseGate>;
  readonly host: CustomerAccountHost;
  /**
   * The release gates, each decided once per build, so an endpoint that
   * reads one builds it per request.
   */
  readonly releases: AccountReleaseLayers;
}

/**
 * The account Layers each customer API request builds its operation from,
 * inside the request's context, so a Layer that can't be built fails only
 * the requests that use it, as unavailable. An endpoint whose Layers carry a
 * release gate provides them inside its own handler, so the gate decides
 * once for its request alone. The website and the API container each
 * provide their own composition.
 */
export class CustomerAccountLayers extends Context.Service<
  CustomerAccountLayers,
  ICustomerAccountLayers
>()("@deskohub-workspace/customer-api/CustomerAccountLayers") {}
