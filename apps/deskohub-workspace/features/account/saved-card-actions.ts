"use server";

import { NexiContractIdSchema } from "@deskohub/nexi";
import { Effect, Schema } from "effect";
import { revalidatePath } from "next/cache";
import { accountActionError } from "@/features/account/account-action-guards";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import {
  SavedCardError,
  SavedCardService,
} from "@/features/account/backend/saved-card.service";
import { CustomerAccountAccessError } from "@/features/account/customer-account";
import { getAccountPath } from "@/features/account/routes";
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
 * as every account action words them, a saved-card failure by its code, and
 * anything else, such as a service that couldn't be built, with `fallback`.
 */
const savedCardActionError =
  (
    locale: Locale,
    messages: SavedCardFailureMessages,
    fallback: SavedCardFailureMessages[SavedCardError["code"]]
  ) =>
  (error: { readonly _tag: string }): PublicSafeActionError => {
    if (error instanceof PublicSafeActionError) return error;
    if (error instanceof CustomerAccountAccessError) {
      return accountActionError(locale)(error);
    }
    if (error instanceof SavedCardError) {
      return new PublicSafeActionError({
        message: messages[error.code]({}, { locale }),
        cause: error,
      });
    }
    return new PublicSafeActionError({
      message: fallback({}, { locale }),
    });
  };

/** The verified session's account, unless it awaits deletion. */
const activeAccountId = Effect.flatMap(
  CurrentCustomerAccount,
  (account) => account.requireActive
).pipe(Effect.map((session) => session.accountId));

/**
 * Starts a card enrollment for the signed-in account and answers Nexi's
 * hosted card verification page for the browser to open. The saved-card
 * service is built only once the session is admitted, so its configuration
 * never hides a session refusal.
 */
const startEnrollment = Effect.fn("account.saved-card.start-enrollment")(
  function* (locale: Locale) {
    const accountId = yield* activeAccountId;
    return yield* Effect.flatMap(SavedCardService, (savedCards) =>
      savedCards.startEnrollment(accountId, locale)
    ).pipe(Effect.provide(SavedCardService.Live));
  },
  (effect, locale) =>
    effect.pipe(
      Effect.provide(CurrentCustomerAccount.Live),
      Effect.mapError(
        savedCardActionError(
          locale,
          startFailureMessages,
          m.accountSavedCardGenericError
        )
      )
    )
);

/**
 * Removes one of the signed-in account's saved cards and revalidates the
 * account pages, so the billing section lists the cards that remain.
 */
const removeCard = Effect.fn("account.saved-card.remove")(
  function* (contractId: typeof NexiContractIdSchema.Type, locale: Locale) {
    const accountId = yield* activeAccountId;
    yield* Effect.flatMap(SavedCardService, (savedCards) =>
      savedCards.removeCard(accountId, contractId)
    ).pipe(Effect.provide(SavedCardService.Live));
    yield* Effect.sync(() => revalidatePath(getAccountPath(locale), "layout"));
    return { status: "removed" } as const;
  },
  (effect, _contractId, locale) =>
    effect.pipe(
      Effect.provide(CurrentCustomerAccount.Live),
      Effect.mapError(
        savedCardActionError(
          locale,
          removalFailureMessages,
          m.accountSavedCardRemovalFailed
        )
      )
    )
);

const startSavedCardEnrollmentAction = defineWorkspaceAction(
  {
    operation: "account.saved-card.start-enrollment",
    schema: startSavedCardEnrollmentSchema,
    logInput: false,
  },
  (_input, { locale }) => startEnrollment(locale)
);

const removeSavedCardAction = defineWorkspaceAction(
  {
    operation: "account.saved-card.remove",
    schema: removeSavedCardSchema,
    logInput: false,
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
