"use server";

import { Data, Effect, Layer, Match, Schema } from "effect";
import { revalidatePath } from "next/cache";
import { accountActionError } from "@/features/account/account-action-guards";
import {
  completeProfileWithTransport,
  deleteAccountWithTransport,
  lookupAresBusinessWithTransport,
  saveLocalePreferenceWithTransport,
  updateProfileWithTransport,
} from "@/features/account/backend/account-transport.server";
import type { AresBusinessBillingDraft } from "@/features/account/backend/ares-business-draft";
import type { CompanyLookupOutcome } from "@/features/account/backend/company-lookup.service";
import type { CustomerAccountDeletionResult } from "@/features/account/backend/current-account-deletion";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CustomerProfileService } from "@/features/account/backend/customer-profile.service";
import { peekLinkedCustomerAccount } from "@/features/account/backend/linked-customer-account";
import { acknowledgeReferralNoticeWithTransport } from "@/features/account/backend/referrals-transport.server";
import {
  type CustomerProfile,
  completeCustomerProfileStandardSchema,
  updateCustomerProfileStandardSchema,
} from "@/features/account/contracts";
import { getAccountPath } from "@/features/account/routes";
import type { Locale } from "@/features/i18n";
import { locales, m } from "@/features/i18n";
import { ReferralReleaseGateRequest } from "@/features/referrals/referral-release-gate.server";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";
import { applySetCookies } from "@/shared/rpc/apply-set-cookies.server";

const deleteCustomerAccountConfirmedSchema = Schema.toStandardSchemaV1(
  Schema.Struct({ confirmed: Schema.Literal(true) }),
  { parseOptions: { errors: "all", onExcessProperty: "error" } }
);

/**
 * The selectable locale preferences, derived from the Inlang `locales` tuple
 * so a locale list change is authoritative here too; the database CHECK
 * derives from the same list.
 */
const localePreferenceSchema = Schema.toStandardSchemaV1(
  Schema.Struct({ locale: Schema.Literals(locales) }),
  { parseOptions: { errors: "all", onExcessProperty: "error" } }
);

const completeCustomerProfileAction = defineWorkspaceAction(
  {
    operation: "account.complete-profile",
    schema: completeCustomerProfileStandardSchema,
    logInput: false,
  },
  (input, { locale }) =>
    completeProfileWithTransport(input, locale).pipe(
      Effect.mapError(accountActionError(locale)),
      Effect.provide(ReferralReleaseGateRequest)
    )
);

const updateCustomerProfileAction = defineWorkspaceAction(
  {
    operation: "account.update-profile",
    schema: updateCustomerProfileStandardSchema,
    logInput: false,
  },
  (input, { locale }) =>
    updateProfileWithTransport(input, locale).pipe(
      Effect.mapError(accountActionError(locale)),
      Effect.provide(ReferralReleaseGateRequest)
    )
);

const noInputSchema = Schema.toStandardSchemaV1(Schema.Struct({}), {
  parseOptions: { errors: "all", onExcessProperty: "error" },
});

/**
 * Reads the profile the account holds now, for a form whose save got an
 * unclear answer. An account without a linked customer holds none; the read
 * never links or creates one.
 */
const readCustomerProfileAction = defineWorkspaceAction(
  {
    operation: "account.read-profile",
    schema: noInputSchema,
    logInput: false,
  },
  (_input, { locale }) =>
    peekLinkedCustomerAccount.pipe(
      Effect.flatMap((account) =>
        Effect.flatMap(CustomerProfileService, (profiles) =>
          profiles.load(account)
        )
      ),
      Effect.catchIf(
        ({ linkReason }) => linkReason === "not-found",
        () => Effect.succeed(null)
      ),
      Effect.map((profile: CustomerProfile | null) => ({ profile })),
      Effect.mapError(accountActionError(locale)),
      Effect.provide(
        Layer.merge(CurrentCustomerAccount.Live, CustomerProfileService.Live)
      )
    )
);

/**
 * Hides the settled outcome of the referral code entered at profile
 * completion. A withheld referral program refuses as unavailable.
 */
const acknowledgeSignupReferralNoticeAction = defineWorkspaceAction(
  {
    operation: "account.acknowledge-signup-referral",
    schema: noInputSchema,
    logInput: false,
  },
  (_input, { locale }) =>
    acknowledgeReferralNoticeWithTransport(locale).pipe(
      Effect.mapError(accountActionError(locale)),
      Effect.provide(ReferralReleaseGateRequest)
    )
);

const updateLocalePreferenceAction = defineWorkspaceAction(
  {
    operation: "account.update-locale-preference",
    schema: localePreferenceSchema,
    logInput: false,
  },
  (input, { locale }) =>
    saveLocalePreferenceWithTransport(input.locale, locale).pipe(
      Effect.mapError(accountActionError(locale)),
      Effect.as({ status: "saved" as const })
    )
);

export type { CustomerAccountDeletionResult } from "@/features/account/backend/current-account-deletion";

class DeletionCookieWriteFailed extends Data.TaggedError(
  "DeletionCookieWriteFailed"
) {}

/**
 * Deletes the signed-in account through Better Auth's delete-user endpoint
 * and revalidates the account layout on every outcome, which covers every
 * section's path and the deleted page.
 */
const deleteCustomerAccountAction = defineWorkspaceAction(
  {
    operation: "account.delete",
    schema: deleteCustomerAccountConfirmedSchema,
    logInput: false,
  },
  (_input, { locale }) =>
    deleteAccountWithTransport(locale).pipe(
      Effect.tap((result) =>
        result.status === "deleted"
          ? Effect.tryPromise({
              try: () => applySetCookies(result.setCookies),
              catch: () => new DeletionCookieWriteFailed(),
            }).pipe(
              Effect.catch(() =>
                Effect.logWarning(
                  "Account deleted but cookie clearing failed.",
                  {
                    code: "account.delete.cookie-clear",
                  }
                )
              )
            )
          : Effect.void
      ),
      Effect.map(
        (result): CustomerAccountDeletionResult =>
          result.status === "deleted" ? { status: "deleted" } : result
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          revalidatePath(getAccountPath(locale), "layout");
        })
      )
    )
);

const aresLookupStandardSchema = Schema.toStandardSchemaV1(
  Schema.Struct({ ico: Schema.String }),
  { parseOptions: { errors: "all", onExcessProperty: "error" } }
);

export type AresBusinessLookupResult =
  | {
      readonly status: "found";
      readonly company: AresBusinessBillingDraft;
    }
  | { readonly status: "invalid-ico"; readonly message: string }
  | { readonly status: "not-found"; readonly message: string }
  | { readonly status: "unavailable"; readonly message: string };

/** The lookup's outcome as the profile forms show it, worded in the locale. */
const aresLookupResult = (
  outcome: CompanyLookupOutcome,
  locale: Locale
): AresBusinessLookupResult =>
  Match.value(outcome).pipe(
    Match.withReturnType<AresBusinessLookupResult>(),
    Match.discriminatorsExhaustive("status")({
      found: (found) => found,
      "invalid-ico": () => ({
        status: "invalid-ico",
        message: m.accountAresLookupInvalidIco({}, { locale }),
      }),
      "not-found": () => ({
        status: "not-found",
        message: m.accountAresLookupNotFound({}, { locale }),
      }),
      unavailable: () => ({
        status: "unavailable",
        message: m.accountAresLookupUnavailable({}, { locale }),
      }),
    })
  );

/**
 * Looks up one Czech company in the public ARES registry for the business
 * billing form, through `CompanyLookupService`.
 */
const lookupAresBusinessAction = defineWorkspaceAction(
  {
    operation: "account.ares-lookup",
    schema: aresLookupStandardSchema,
    logInput: false,
  },
  (input, { locale }) =>
    lookupAresBusinessWithTransport(input.ico, locale).pipe(
      Effect.map((outcome) => aresLookupResult(outcome, locale)),
      Effect.mapError(accountActionError(locale))
    )
);

export const lookupAresBusiness: typeof lookupAresBusinessAction = async (
  ...args: Parameters<typeof lookupAresBusinessAction>
) => {
  "use server";
  return await lookupAresBusinessAction(...args);
};

export const completeCustomerProfile: typeof completeCustomerProfileAction =
  async (...args: Parameters<typeof completeCustomerProfileAction>) => {
    "use server";
    return await completeCustomerProfileAction(...args);
  };

export const updateCustomerProfile: typeof updateCustomerProfileAction = async (
  ...args: Parameters<typeof updateCustomerProfileAction>
) => {
  "use server";
  return await updateCustomerProfileAction(...args);
};

export const readCustomerProfile: typeof readCustomerProfileAction = async (
  ...args: Parameters<typeof readCustomerProfileAction>
) => {
  "use server";
  return await readCustomerProfileAction(...args);
};

export const updateLocalePreference: typeof updateLocalePreferenceAction =
  async (...args: Parameters<typeof updateLocalePreferenceAction>) => {
    "use server";
    return await updateLocalePreferenceAction(...args);
  };

export const deleteCustomerAccount: typeof deleteCustomerAccountAction = async (
  ...args: Parameters<typeof deleteCustomerAccountAction>
) => {
  "use server";
  return await deleteCustomerAccountAction(...args);
};

export const acknowledgeSignupReferralNotice: typeof acknowledgeSignupReferralNoticeAction =
  async (...args: Parameters<typeof acknowledgeSignupReferralNoticeAction>) => {
    "use server";
    return await acknowledgeSignupReferralNoticeAction(...args);
  };
