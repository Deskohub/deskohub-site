import {
  type CustomerAccountHost,
  CustomerAccountLayers as Layers,
} from "@deskohub/workspace-backend/features/customer-api/customer-account-layers";
import { Effect, Layer } from "effect";
import { AccountDataExportService } from "@/features/account/backend/account-data-export.service";
import { SavedPaymentMethodsReleaseGateForRun } from "@/features/account/backend/account-release-gates-run";
import {
  liveAccountServiceLayers,
  runAccountReleaseLayers,
} from "@/features/account/backend/account-state-capabilities";
import { AnalyticsPersonAnonymisation } from "@/features/account/backend/analytics-person-anonymisation";
import { CustomerAccountDeletionEndpoint } from "@/features/account/backend/auth/delete-account-endpoint";
import { avatarUploadsDirectly } from "@/features/account/backend/avatar-transport.server";
import { CompanyLookupService } from "@/features/account/backend/company-lookup.service";
import { CustomerInvoiceService } from "@/features/account/backend/customer-invoice.service";
import { CustomerLocalePreference } from "@/features/account/backend/customer-locale-preference.service";
import { SavedCardService } from "@/features/account/backend/saved-card.service";
import { hasInstalledPreviewWithoutSavedCards } from "@/features/account/preview-saved-cards.server";
import { AccountRoleGrants } from "@/features/administrators/backend/account-role-grants.service";
import { AnalyticsConsentLedger } from "@/features/legal/backend/analytics-consent-ledger";
import { MarketingConsentLedger } from "@/features/legal/backend/marketing-consent-ledger";
import { MarketingPreferences } from "@/features/legal/backend/marketing-preferences.service";
import { getWorkspaceRuntimeCallbackOrigin } from "@/shared/backend/config/workspace-url.config";

export type { CustomerAccountServiceLayers } from "@deskohub/workspace-backend/features/customer-api/customer-account-layers";

/** The website's own avatar transport and referral link origin. */
export const websiteAccountHost: CustomerAccountHost = {
  avatarUploadsDirectly,
  savedCardsSupported: Effect.sync(
    () => !hasInstalledPreviewWithoutSavedCards()
  ),
  callbackOrigin: getWorkspaceRuntimeCallbackOrigin,
};

/**
 * The website's account Layers for the customer API, over its live services
 * and run release gates.
 */
export class CustomerAccountLayers extends Layers {
  static Live = Layer.succeed(Layers, {
    services: {
      ...liveAccountServiceLayers,
      savedCards: SavedCardService.Live,
      marketingPreferences: MarketingPreferences.AccountScoped,
      consentLedger: MarketingConsentLedger.Live,
      roleGrants: AccountRoleGrants.Live,
      accountDeletion: CustomerAccountDeletionEndpoint.Default,
      analyticsConsentLedger: AnalyticsConsentLedger.Live,
      analyticsPersonAnonymisation: AnalyticsPersonAnonymisation.Live,
      localePreference: CustomerLocalePreference.Live,
      dataExport: AccountDataExportService.ForProvidedAuthentication,
      invoices: CustomerInvoiceService.ForCurrentAccount,
      companyLookup: CompanyLookupService.ForCurrentAccount,
    },
    releases: runAccountReleaseLayers,
    savedPaymentMethodsRelease: SavedPaymentMethodsReleaseGateForRun,
    host: websiteAccountHost,
  });
}
