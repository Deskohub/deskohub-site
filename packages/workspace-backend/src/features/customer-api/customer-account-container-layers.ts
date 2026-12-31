import { Effect, Layer, Option } from "effect";
import { WorkspaceNexiLayer } from "../../shared/backend/config/nexi.config";
import { WorkspaceCloudinaryFromConfig } from "../../shared/cloudinary";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { workspaceCallbackOriginConfig } from "../../shared/deployment/workspace-url.config";
import { ContainerAccountDataExportSources } from "../account/account-data-export-container-sources";
import { ContainerAccountDeletionEndpoint } from "../account/auth/container-account-deletion-endpoint";
import { AccountDataExportService } from "../account/backend/account-data-export.service";
import { AccountDataExportRecords } from "../account/backend/account-data-export-records";
import {
  AccountAvatarReleaseGateForRun,
  PasskeyReleaseGateForRun,
  SavedPaymentMethodsReleaseGateForRun,
} from "../account/backend/account-release-gates-run";
import { AnalyticsPersonAnonymisation } from "../account/backend/analytics-person-anonymisation";
import { CustomerAgentConnections } from "../account/backend/auth/customer-agent-connections.service";
import { CustomerPasskeys } from "../account/backend/auth/customer-passkeys.service";
import { CompanyLookupService } from "../account/backend/company-lookup.service";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import { CustomerAvatarService } from "../account/backend/customer-avatar.service";
import { ContainerCustomerAvatarSettings } from "../account/backend/customer-avatar-assets";
import { CustomerInvoiceService } from "../account/backend/customer-invoice.service";
import { CustomerInvoiceRecords } from "../account/backend/customer-invoice-records";
import { CustomerLocalePreference } from "../account/backend/customer-locale-preference.service";
import {
  isInstalledPreviewSavedCardHost,
  withPreviewDisabledSavedCards,
} from "../account/backend/saved-card/preview-saved-card";
import { SavedCardService } from "../account/backend/saved-card/saved-card.service";
import { SavedCardContractRepository } from "../account/backend/saved-card/saved-card-contract.repository";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { StandaloneFeatureFlagSourcesLayer } from "../feature-flags/backend/standalone-feature-flag-sources";
import { AnalyticsConsentLedger } from "../legal/backend/analytics-consent-ledger";
import { MarketingManagementService } from "../legal/backend/marketing-management.service";
import { MarketingManagementCookies } from "../legal/backend/marketing-management-cookies";
import { MarketingPreferences } from "../legal/backend/marketing-preferences.service";
import { PublishedMarketingConsentLedger } from "../legal/backend/published-marketing-consent-ledger";
import { ReferralService } from "../referrals/referral.service";
import { ReferralReleaseGateForRun } from "../referrals/referral-release-gate-run";
import { ReferralSignupIntentRepository } from "../referrals/signup-intent.repository";
import {
  ContainerAccountSections,
  ContainerCurrentAccount,
  ContainerCustomerProfile,
} from "./container-customer-account";
import { CustomerAccountLayers } from "./customer-account-layers";
import {
  type CustomerContainerServices,
  customerContainerServices,
} from "./customer-container-services";

/**
 * The authentication the request's session middleware read, as the
 * website's reads its own request: a service built while a request is
 * served reads it, and without one it reads no session.
 */
const requestAuthentication = Layer.unwrap(
  Effect.map(
    Effect.serviceOption(CustomerAuthentication),
    Option.match({
      onNone: () =>
        Layer.succeed(CustomerAuthentication, {
          currentUser: Effect.succeed(null),
        }),
      onSome: (authentication) =>
        Layer.succeed(CustomerAuthentication, authentication),
    })
  )
);

/**
 * The account state's services over the container's providers, for the
 * session `authentication` reads. Better Auth's passkey and assistant
 * readers come from the caller, which knows the request's headers.
 */
export const containerAccountStateServices = (
  container: Layer.Layer<CustomerContainerServices>,
  authentication: Layer.Layer<CustomerAuthentication>
) => ({
  currentAccount: ContainerCurrentAccount.pipe(Layer.provide(container)),
  profile: ContainerCustomerProfile.pipe(Layer.provide(container)),
  avatar: CustomerAvatarService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        ContainerCustomerAvatarSettings,
        WorkspaceCloudinaryFromConfig,
        ContainerAccountSections
      )
    ),
    Layer.provide(authentication),
    Layer.provide(container)
  ),
  reviewAccounts: container,
  referrals: ReferralService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CustomerAccountLinkRepository.Default,
        ContainerAccountSections,
        ContainerDotypos
      )
    ),
    Layer.provide(authentication),
    Layer.provide(container)
  ),
  signupIntents: ReferralSignupIntentRepository.Default.pipe(
    Layer.provide(container)
  ),
});

/**
 * The account Layers the API container serves the customer API from: the
 * backend's own services over the container's providers, each built lazily
 * from configuration when a request first needs it. The database, its
 * advisory lock, and the review accounts come from the container, and the
 * deletion endpoint from its Better Auth instance when one is configured.
 */
export const CustomerAccountContainerLayers = Layer.effect(
  CustomerAccountLayers,
  Effect.gen(function* () {
    const container = yield* customerContainerServices;
    const installedPreviewAtBuild = isInstalledPreviewSavedCardHost(
      yield* Effect.context<never>()
    );
    const accountDeletion = yield* Layer.build(
      ContainerAccountDeletionEndpoint
    ).pipe(Effect.scoped);

    const links = CustomerAccountLinkRepository.Default;
    return CustomerAccountLayers.of({
      services: {
        ...containerAccountStateServices(container, requestAuthentication),
        passkeys: Layer.succeed(CustomerPasskeys, yield* CustomerPasskeys),
        assistants: Layer.succeed(
          CustomerAgentConnections,
          yield* CustomerAgentConnections
        ),
        marketingPreferences: MarketingPreferences.AccountScopedDefault.pipe(
          Layer.provide(
            Layer.mergeAll(
              MarketingManagementCookies.none,
              MarketingManagementService.Default
            )
          ),
          Layer.provide(container)
        ),
        consentLedger: PublishedMarketingConsentLedger.Default.pipe(
          Layer.provide(container)
        ),
        roleGrants: AccountRoleGrants.Default.pipe(Layer.provide(container)),
        accountDeletion: Layer.succeedContext(accountDeletion),
        analyticsConsentLedger: AnalyticsConsentLedger.Default.pipe(
          Layer.provide(
            Layer.merge(container, StandaloneFeatureFlagSourcesLayer)
          )
        ),
        analyticsPersonAnonymisation:
          AnalyticsPersonAnonymisation.RequestedFromWebsite,
        invoices: CustomerInvoiceService.FromRecords.pipe(
          Layer.provide(CustomerInvoiceRecords.Default),
          Layer.provide(
            Layer.mergeAll(links, AccountingSnapshotKeyService.Default)
          ),
          Layer.provide(container)
        ),
        savedCards: withPreviewDisabledSavedCards(
          SavedCardService.Default.pipe(
            Layer.provide(
              Layer.mergeAll(
                WorkspaceNexiLayer,
                SavedCardContractRepository.Default,
                ContainerAccountSections
              )
            ),
            Layer.provide(container)
          ),
          installedPreviewAtBuild
        ),
        companyLookup: CompanyLookupService.ForCurrentAccount,
        localePreference: CustomerLocalePreference.Default.pipe(
          Layer.provide(ContainerAccountSections),
          Layer.provide(container)
        ),
        dataExport: AccountDataExportService.FromRecords.pipe(
          Layer.provide(AccountDataExportRecords.Default),
          Layer.provide(
            Layer.mergeAll(
              ContainerCurrentAccount,
              links,
              ContainerAccountDataExportSources
            )
          ),
          Layer.provide(container)
        ),
      },
      // The container is the backend: avatar bytes come through it.
      host: {
        avatarUploadsDirectly: Effect.succeed(false),
        callbackOrigin: workspaceCallbackOriginConfig,
        savedCardsSupported: Effect.succeed(!installedPreviewAtBuild),
      },
      releases: {
        referralRelease: ReferralReleaseGateForRun.pipe(
          Layer.provide(StandaloneFeatureFlagSourcesLayer)
        ),
        passkeyRelease: PasskeyReleaseGateForRun.pipe(
          Layer.provide(StandaloneFeatureFlagSourcesLayer)
        ),
        avatarRelease: AccountAvatarReleaseGateForRun.pipe(
          Layer.provide(StandaloneFeatureFlagSourcesLayer)
        ),
      },
      savedPaymentMethodsRelease: SavedPaymentMethodsReleaseGateForRun.pipe(
        Layer.provide(StandaloneFeatureFlagSourcesLayer)
      ),
    });
  })
);
