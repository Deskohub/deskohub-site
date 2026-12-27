import type { DotyposCustomerId } from "@deskohub/dotypos";
import type {
  CustomerProfile,
  CustomerProfileSave,
} from "@deskohub/workspace-customer-api";
import {
  CustomerAccountAccessError,
  type CustomerAccountId,
  customerAccountUnavailable,
  isCustomerProfileMissing,
  mapCustomerAccountFailure,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { Context, Effect, Layer } from "effect";
import type { ReferralSignupIntent } from "../../referrals/signup-intent.repository";
import { ReviewAccounts } from "../../review-accounts/backend/review-accounts.repository";
import type { LinkedCustomerAccount } from "../customer-account";
import { requireAccountActivity } from "./customer-account-activity";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import {
  CustomerAccountSections,
  HeldCustomerAccount,
} from "./customer-account-sections";
import { CustomerDotyposAdapter } from "./customer-dotypos-adapter.service";
import {
  customerAccountLinkSteps,
  existingLinkOr,
  linkExactEmailCustomer,
} from "./held-customer-account-link";

const readLinkedProfile = (
  dotypos: CustomerDotyposAdapter["Service"],
  customerId: DotyposCustomerId
) =>
  dotypos.readCustomerProfile(customerId).pipe(
    Effect.mapError(mapCustomerAccountFailure("dotypos.customer-lookup")),
    Effect.flatMap((profile) =>
      profile
        ? Effect.succeed(profile)
        : Effect.fail(customerAccountUnavailable("dotypos.customer-lookup"))
    )
  );

/**
 * The profile a completion ended with, the account it is linked to, and
 * whether this completion created that link rather than finding one.
 */
type CustomerProfileCreation = {
  readonly account: LinkedCustomerAccount;
  readonly profile: CustomerProfile;
  readonly created: boolean;
};

interface ICustomerProfileService {
  readonly load: (
    account: LinkedCustomerAccount
  ) => Effect.Effect<CustomerProfile, CustomerAccountAccessError>;
  readonly update: (
    account: LinkedCustomerAccount,
    input: CustomerProfileSave
  ) => Effect.Effect<CustomerProfile, CustomerAccountAccessError>;
  /**
   * Creates or finds the account's Dotypos customer for its login email,
   * holding the account's section. Inside a section that already holds the
   * account, such as checkout state creation, it runs under that hold.
   * The signup referral is stored with the link only when this call creates
   * it; recording it is left to the caller once the section is released.
   */
  readonly create: (
    accountId: CustomerAccountId,
    input: CustomerProfileSave,
    signupReferral?: ReferralSignupIntent
  ) => Effect.Effect<CustomerProfileCreation, CustomerAccountAccessError>;
}

export class CustomerProfileService extends Context.Service<
  CustomerProfileService,
  ICustomerProfileService
>()("@deskohub-workspace/account/CustomerProfileService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const links = yield* CustomerAccountLinkRepository;
      const sections = yield* CustomerAccountSections;
      const dotypos = yield* CustomerDotyposAdapter;
      const reviewAccounts = yield* ReviewAccounts;
      const heldResolution = customerAccountLinkSteps(
        links,
        dotypos,
        sections,
        reviewAccounts.isReviewAccount
      );

      const load = Effect.fn("CustomerProfileService.load")(
        (account: LinkedCustomerAccount) =>
          requireAccountActivity(links, account.accountId).pipe(
            Effect.andThen(
              readLinkedProfile(dotypos, account.dotyposCustomerId)
            )
          )
      );

      const update = Effect.fn("CustomerProfileService.update")(
        (account: LinkedCustomerAccount, input: CustomerProfileSave) =>
          sections.withActiveAccount(
            account.accountId,
            Effect.gen(function* () {
              yield* dotypos
                .updateCustomerProfile(account.dotyposCustomerId, input)
                .pipe(
                  Effect.mapError(
                    mapCustomerAccountFailure("dotypos.customer-lookup")
                  )
                );
              return yield* readLinkedProfile(
                dotypos,
                account.dotyposCustomerId
              );
            }),
            { recheck: "active" }
          )
      );

      /** The account's existing link, else a linked or new customer. */
      const createHeld = Effect.fn("CustomerProfileService.createHeld")(
        function* (
          input: CustomerProfileSave,
          signupReferral?: ReferralSignupIntent
        ) {
          const outcome = yield* existingLinkOr(
            heldResolution,
            linkOrCreate(input, signupReferral)
          );
          if ("profile" in outcome) return outcome;
          // Holding the account, only this call can have claimed the link.
          return {
            account: outcome.account,
            profile: yield* readLinkedProfile(
              dotypos,
              outcome.account.dotyposCustomerId
            ),
            created: outcome.autoLinked,
          } satisfies CustomerProfileCreation;
        }
      );

      /** Runs under the login email's customer lock, through the create. */
      const linkOrCreate = Effect.fn("CustomerProfileService.linkOrCreate")(
        function* (
          input: CustomerProfileSave,
          signupReferral?: ReferralSignupIntent
        ) {
          const { accountId, email } = yield* HeldCustomerAccount;

          // Resolve before creating, so a returning customer's exact-email
          // profile, or the one an earlier attempt created before its link
          // write failed, is linked instead of duplicated.
          const resolution = yield* linkExactEmailCustomer(
            heldResolution,
            signupReferral
          ).pipe(
            Effect.catchIf(isCustomerProfileMissing, () => Effect.succeed(null))
          );
          if (resolution) return resolution;

          const provisioningId = crypto.randomUUID();
          const reserve = (customerId: DotyposCustomerId | null) =>
            links.reserve(accountId, { id: provisioningId, customerId }).pipe(
              Effect.mapError(mapCustomerAccountFailure("account-link.claim")),
              Effect.flatMap((reserved) =>
                reserved
                  ? Effect.void
                  : Effect.fail(
                      customerAccountUnavailable("account-link.claim")
                    )
              )
            );
          yield* reserve(null);
          const created = yield* dotypos
            .createCustomerProfile({ email, profile: input }, provisioningId)
            .pipe(
              Effect.tapError((failure) =>
                failure._tag === "CustomerCreationRefused"
                  ? links.cancelProvisioning(accountId, {
                      id: provisioningId,
                      customerId: null,
                    })
                  : Effect.void
              ),
              Effect.mapError(
                mapCustomerAccountFailure("dotypos.customer-lookup")
              )
            );

          // Commit the reservation separately so a failed claim transaction
          // (including referral or outbox writes) cannot lose the known ID.
          yield* reserve(created.customerId);
          const claimed = yield* links
            .claim(
              accountId,
              created.customerId,
              signupReferral,
              provisioningId
            )
            .pipe(
              Effect.mapError(mapCustomerAccountFailure("account-link.claim"))
            );
          if (claimed.kind === "claimed") {
            return yield* new CustomerAccountAccessError({
              reason: "link-required",
              linkReason: "claimed",
            });
          }

          const account = {
            accountId,
            dotyposCustomerId: claimed.customerId,
          };
          if (claimed.customerId === created.customerId) {
            return {
              account,
              profile: created.profile,
              created: claimed.created,
            } satisfies CustomerProfileCreation;
          }

          const profile = yield* readLinkedProfile(dotypos, claimed.customerId);
          return {
            account,
            profile,
            created: claimed.created,
          } satisfies CustomerProfileCreation;
        }
      );

      const create = Effect.fn("CustomerProfileService.create")(
        (
          accountId: CustomerAccountId,
          input: CustomerProfileSave,
          signupReferral?: ReferralSignupIntent
        ) =>
          sections.withActiveAccount(
            accountId,
            createHeld(input, signupReferral),
            { recheck: "active" }
          )
      );

      return {
        create,
        load,
        update,
      } satisfies ICustomerProfileService;
    })
  );

  /**
   * The service whose sections read the session through the
   * `CustomerAuthentication` the caller provides.
   */
  static ForProvidedAuthentication = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CustomerAccountLinkRepository.Live,
        CustomerAccountSections.ForProvidedAuthentication,
        CustomerDotyposAdapter.Live,
        ReviewAccounts.Live
      )
    )
  );
}
