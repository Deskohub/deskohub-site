"use server";

import { Effect, Schema } from "effect";
import { revalidatePath } from "next/cache";
import { accountActionError } from "@/features/account/account-action-guards";
import { SavedPaymentMethodsReleaseGate } from "@/features/account/backend/account-release-gates";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { peekLinkedCustomerAccount } from "@/features/account/backend/linked-customer-account";
import {
  NexiContractIdSchema,
  SavedCardError,
  SavedCardService,
} from "@/features/account/backend/saved-card.service";
import type { CustomerAccountAccessError } from "@/features/account/customer-account";
import { getAccountPath } from "@/features/account/routes";
import { SavedPaymentMethodsReleaseGateRequest } from "@/features/account/server/account-release-gates.server";
import { type Locale, m } from "@/features/i18n";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";
import { PublicSafeActionError } from "@/shared/utils/safe-action-client";

const parseOptions = {
  parseOptions: { errors: "all", onExcessProperty: "error" },
} as const;

const startSavedCardEnrollmentSchema = Schema.toStandardSchemaV1(
  Schema.Struct({}),
  parseOptions
);

const removeSavedCardSchema = Schema.toStandardSchemaV1(
  Schema.Struct({ contractId: NexiContractIdSchema }),
  parseOptions
);

type SavedCardFailureMessages = Record<
  SavedCardError["code"],
  (inputs: Record<string, never>, options: { locale: Locale }) => string
>;

const startFailureMessages: SavedCardFailureMessages = {
  card_failed: m.accountSavedCardFlowFailed,
  enrollment_limit: m.accountSavedCardEnrollmentLimit,
  enrollment_unresolved: m.accountSavedCardGenericError,
  unavailable: m.accountSavedCardGenericError,
};

const removalFailureMessages: SavedCardFailureMessages = {
  card_failed: m.accountSavedCardRemovalFailed,
  enrollment_limit: m.accountSavedCardRemovalFailed,
  enrollment_unresolved: m.accountSavedCardRemovalFailed,
  unavailable: m.accountSavedCardRemovalRetry,
};

/**
 * Words a refused saved-card action in the action's locale: account refusals
 * as every account action words them, a saved-card failure by its code.
 * Any other typed failure keeps the action's `fallback` copy; a defect, such
 * as a misconfigured Nexi service, reads as every action's unexpected failure.
 */
const savedCardActionErrors = (
  locale: Locale,
  messages: SavedCardFailureMessages
) => ({
  CustomerAccountAccessError: (error: CustomerAccountAccessError) =>
    Effect.fail(accountActionError(locale)(error)),
  SavedCardError: (error: SavedCardError) =>
    Effect.fail(
      new PublicSafeActionError({
        message: messages[error.code]({}, { locale }),
        cause: error,
      })
    ),
});

/** Admit only linked accounts with saved payment methods enabled. */
const linkedAccountId = Effect.gen(function* () {
  const account = yield* peekLinkedCustomerAccount;
  if (!(yield* SavedPaymentMethodsReleaseGate.isOpen))
    return yield* new SavedCardError({ code: "unavailable" });
  return account.accountId;
}).pipe(Effect.provide(SavedPaymentMethodsReleaseGateRequest));

/**
 * Starts a card enrollment for the signed-in linked account and answers Nexi's
 * hosted card verification page for the browser to open. The saved-card
 * service is built only once the account is admitted, so its configuration
 * never hides an account refusal.
 */
const startEnrollment = Effect.fn("account.saved-card.start-enrollment")(
  function* (locale: Locale) {
    const accountId = yield* linkedAccountId;
    return yield* Effect.flatMap(SavedCardService, (savedCards) =>
      savedCards.startEnrollment(accountId, locale)
    ).pipe(Effect.provide(SavedCardService.Live));
  },
  (effect, locale) =>
    effect.pipe(
      Effect.provide(CurrentCustomerAccount.Live),
      Effect.catchTags(savedCardActionErrors(locale, startFailureMessages))
    )
);

/**
 * Removes one of the signed-in linked account's saved cards and revalidates the
 * account pages, so the billing section lists the cards that remain.
 */
const removeCard = Effect.fn("account.saved-card.remove")(
  function* (contractId: typeof NexiContractIdSchema.Type, locale: Locale) {
    const accountId = yield* linkedAccountId;
    yield* Effect.flatMap(SavedCardService, (savedCards) =>
      savedCards.removeCard(accountId, contractId)
    ).pipe(Effect.provide(SavedCardService.Live));
    yield* Effect.sync(() => revalidatePath(getAccountPath(locale), "layout"));
    return { status: "removed" } as const;
  },
  (effect, _contractId, locale) =>
    effect.pipe(
      Effect.provide(CurrentCustomerAccount.Live),
      Effect.catchTags(savedCardActionErrors(locale, removalFailureMessages))
    )
);

const startSavedCardEnrollmentAction = defineWorkspaceAction(
  {
    operation: "account.saved-card.start-enrollment",
    schema: startSavedCardEnrollmentSchema,
    logInput: false,
    fallback: m.accountSavedCardGenericError,
  },
  (_input, { locale }) => startEnrollment(locale)
);

const removeSavedCardAction = defineWorkspaceAction(
  {
    operation: "account.saved-card.remove",
    schema: removeSavedCardSchema,
    logInput: false,
    fallback: m.accountSavedCardRemovalFailed,
  },
  ({ contractId }, { locale }) => removeCard(contractId, locale)
);

export const startSavedCardEnrollment: typeof startSavedCardEnrollmentAction =
  async (...args: Parameters<typeof startSavedCardEnrollmentAction>) => {
    "use server";
    return await startSavedCardEnrollmentAction(...args);
  };

export const removeSavedCard: typeof removeSavedCardAction = async (
  ...args: Parameters<typeof removeSavedCardAction>
) => {
  "use server";
  return await removeSavedCardAction(...args);
};
