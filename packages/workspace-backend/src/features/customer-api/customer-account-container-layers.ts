import { Data, Effect, Layer, Option } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import type { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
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
import { CustomerAgentClientDirectory } from "../account/backend/auth/customer-agent-client-directory.service";
import { CustomerAgentConnections } from "../account/backend/auth/customer-agent-connections.service";
import { CustomerPasskeys } from "../account/backend/auth/customer-passkeys.service";
import { CompanyLookupService } from "../account/backend/company-lookup.service";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import { CustomerAvatarService } from "../account/backend/customer-avatar.service";
import { ContainerCustomerAvatarSettings } from "../account/backend/customer-avatar-assets";
import { CustomerDotyposAdapter } from "../account/backend/customer-dotypos-adapter.service";
import { CustomerInvoiceService } from "../account/backend/customer-invoice.service";
import { CustomerInvoiceRecords } from "../account/backend/customer-invoice-records";
import { CustomerLocalePreference } from "../account/backend/customer-locale-preference.service";
import { CustomerProfileService } from "../account/backend/customer-profile.service";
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
import type { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { CustomerAccountLayers } from "./customer-account-layers";

/**
 * The API container has no Better Auth passkey or OAuth consent reader, so
 * its passkeys and agent connections are unavailable.
 */
class ContainerBetterAuthReaderMissing extends Data.TaggedError(
  "ContainerBetterAuthReaderMissing"
) {}

const containerRequestHeadersUnavailable = Effect.fail(
  new ContainerBetterAuthReaderMissing()
);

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
 * The account Layers the API container serves the customer API from: the
 * backend's own services over the container's providers, each built lazily
 * from configuration when a request first needs it. The database, its
 * advisory lock, and the review accounts come from the container, and the
 * deletion endpoint from its Better Auth instance when one is configured.
 */
export const CustomerAccountContainerLayers = Layer.effect(
  CustomerAccountLayers,
  Effect.gen(function* () {
    const container = Layer.succeedContext(
      yield* Effect.context<
        WorkspaceDatabase | WorkspaceDatabaseAdvisoryLock | ReviewAccounts
      >()
    );
    const accountDeletion = yield* Layer.build(
      ContainerAccountDeletionEndpoint
    ).pipe(Effect.scoped);

    const links = CustomerAccountLinkRepository.Default;
    const sections = CustomerAccountSections.Default.pipe(Layer.provide(links));
    const dotypos = CustomerDotyposAdapter.Default.pipe(
      Layer.provide(ContainerDotypos)
    );
    const currentAccount = CurrentCustomerAccount.resolvingThrough(
      dotypos
    ).pipe(Layer.provide(Layer.mergeAll(links, sections)));

    return CustomerAccountLayers.of({
      services: {
        currentAccount: currentAccount.pipe(Layer.provide(container)),
        profile: CustomerProfileService.Default.pipe(
          Layer.provide(Layer.mergeAll(links, sections, dotypos)),
          Layer.provide(container)
        ),
        avatar: CustomerAvatarService.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              ContainerCustomerAvatarSettings,
              WorkspaceCloudinaryFromConfig,
              sections
            )
          ),
          Layer.provide(requestAuthentication),
          Layer.provide(container)
        ),
        passkeys: CustomerPasskeys.fromRequestHeaders(
          containerRequestHeadersUnavailable,
          () => Promise.resolve([])
        ),
        assistants: CustomerAgentConnections.fromRequestHeaders(
          containerRequestHeadersUnavailable,
          () => Promise.resolve([])
        ).pipe(
          Layer.provide(
            CustomerAgentClientDirectory.fromRequestHeaders(
              containerRequestHeadersUnavailable,
              () => ({ findPublicClient: () => Promise.resolve(null) })
            )
          )
        ),
        reviewAccounts: container,
        referrals: ReferralService.Default.pipe(
          Layer.provide(Layer.mergeAll(links, sections, ContainerDotypos)),
          Layer.provide(requestAuthentication),
          Layer.provide(container)
        ),
        signupIntents: ReferralSignupIntentRepository.Default.pipe(
          Layer.provide(container)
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
          Layer.provide(container)
        ),
        // The container holds no PostHog person privacy key: the website
        // anonymises the person once the forwarded request answers.
        analyticsPersonAnonymisation:
          AnalyticsPersonAnonymisation.DeferredToWebsite,
        invoices: CustomerInvoiceService.FromRecords.pipe(
          Layer.provide(CustomerInvoiceRecords.Default),
          Layer.provide(
            Layer.mergeAll(links, AccountingSnapshotKeyService.Default)
          ),
          Layer.provide(container)
        ),
        savedCards: SavedCardService.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              WorkspaceNexiLayer,
              SavedCardContractRepository.Default,
              sections
            )
          ),
          Layer.provide(container)
        ),
        companyLookup: CompanyLookupService.ForCurrentAccount,
        localePreference: CustomerLocalePreference.Default.pipe(
          Layer.provide(sections),
          Layer.provide(container)
        ),
        dataExport: AccountDataExportService.FromRecords.pipe(
          Layer.provide(AccountDataExportRecords.Default),
          Layer.provide(
            Layer.mergeAll(
              currentAccount,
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
