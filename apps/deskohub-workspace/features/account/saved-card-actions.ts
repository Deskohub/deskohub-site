"use server";

import { Effect, Schema } from "effect";
import { revalidatePath } from "next/cache";
import { accountActionError } from "@/features/account/account-action-guards";
import { SavedPaymentMethodsReleaseGate } from "@/features/account/backend/account-release-gates";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { peekLinkedCustomerAccount } from "@/features/account/backend/linked-customer-account";
import {
  NexiContractIdSchema,
  NexiOrderIdSchema,
  SavedCardError,
  SavedCardService,
} from "@/features/account/backend/saved-card.service";
import type { CustomerAccountAccessError } from "@/features/account/customer-account";
import { hasInstalledPreviewWithoutSavedCards } from "@/features/account/preview-saved-cards.server";
import {
  getAccountPath,
  isUnlimitedRenewalCardReplacementOrderId,
} from "@/features/account/routes";
import { SavedPaymentMethodsReleaseGateRequest } from "@/features/account/server/account-release-gates.server";
import { type Locale, m } from "@/features/i18n";
import { orderIdSchema } from "@/features/order";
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

const replaceUnlimitedRenewalCardSchema = Schema.toStandardSchemaV1(
  Schema.Struct({ orderId: orderIdSchema }),
  parseOptions
);

const verifyUnlimitedRenewalCardReplacementSchema = Schema.toStandardSchemaV1(
  Schema.Struct({ orderId: Schema.NonEmptyString }),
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

const replacementStartFailureMessages: SavedCardFailureMessages = {
  card_failed: m.accountUnlimitedAutoRenewalCardReplacementError,
  enrollment_limit: m.accountUnlimitedAutoRenewalCardReplacementError,
  enrollment_unresolved: m.accountUnlimitedAutoRenewalCardReplacementError,
  unavailable: m.accountUnlimitedAutoRenewalCardReplacementError,
};

const removalFailureMessages: SavedCardFailureMessages = {
  card_failed: m.accountSavedCardRemovalFailed,
  enrollment_limit: m.accountSavedCardRemovalFailed,
  enrollment_unresolved: m.accountSavedCardRemovalFailed,
  unavailable: m.accountSavedCardRemovalRetry,
};

const replacementVerificationFailureMessages: SavedCardFailureMessages = {
  card_failed: m.accountUnlimitedAutoRenewalCardReplacementError,
  enrollment_limit: m.accountUnlimitedAutoRenewalCardReplacementError,
  enrollment_unresolved: m.accountUnlimitedAutoRenewalCardReplacementError,
  unavailable: m.accountUnlimitedAutoRenewalCardReplacementError,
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

const requireSavedCardVault = Effect.fnUntraced(function* () {
  if (hasInstalledPreviewWithoutSavedCards()) {
    return yield* new SavedCardError({ code: "unavailable" });
  }
});

const linkedAccountId = Effect.suspend(() =>
  peekLinkedCustomerAccount.pipe(
    Effect.map((account) => account.accountId),
    Effect.provide(CurrentCustomerAccount.Live)
  )
);

/** Billing card management is independent of scheduled renewal replacement. */
const savedPaymentMethodsAccountId = Effect.gen(function* () {
  const accountId = yield* linkedAccountId;
  if (!(yield* SavedPaymentMethodsReleaseGate.isOpen))
    return yield* new SavedCardError({ code: "unavailable" });
  return accountId;
}).pipe(Effect.provide(SavedPaymentMethodsReleaseGateRequest));

/**
 * Starts a card enrollment for the signed-in linked account and answers Nexi's
 * hosted card verification page for the browser to open. The saved-card
 * service is built only once the account is admitted, so its configuration
 * never hides an account refusal.
 */
const startEnrollment = Effect.fn("account.saved-card.start-enrollment")(
  function* (locale: Locale) {
    yield* requireSavedCardVault();
    const accountId = yield* savedPaymentMethodsAccountId;
    return yield* Effect.flatMap(SavedCardService, (savedCards) =>
      savedCards.startEnrollment(accountId, locale)
    ).pipe(
      Effect.map(({ hostedPage }) => ({ hostedPage })),
      Effect.provide(SavedCardService.Live)
    );
  },
  (effect, locale) =>
    effect.pipe(
      Effect.catchTags(savedCardActionErrors(locale, startFailureMessages))
    )
);

/** Starts hosted verification for the card tied to one pending renewal. */
const startUnlimitedRenewalCardReplacement = Effect.fn(
  "account.saved-card.replace-unlimited-renewal-card"
)(
  function* (orderId: typeof orderIdSchema.Type, locale: Locale) {
    yield* requireSavedCardVault();
    const accountId = yield* linkedAccountId;
    return yield* Effect.flatMap(SavedCardService, (savedCards) =>
      savedCards.startEnrollment(accountId, locale, orderId)
    ).pipe(
      Effect.map(({ hostedPage }) => ({ hostedPage })),
      Effect.provide(SavedCardService.Live)
    );
  },
  (effect, _orderId, locale) =>
    effect.pipe(
      Effect.catchTags(
        savedCardActionErrors(locale, replacementStartFailureMessages)
      )
    )
);

/** Rechecks an owned replacement order before Account announces its outcome. */
const verifyUnlimitedRenewalCardReplacementForAccount = Effect.fn(
  "account.saved-card.verify-unlimited-renewal-card-replacement"
)(
  function* (orderId: string, _locale: Locale) {
    yield* requireSavedCardVault();
    const accountId = yield* linkedAccountId;
    if (!isUnlimitedRenewalCardReplacementOrderId(orderId)) {
      return { status: "not_found" } as const;
    }
    return yield* Effect.flatMap(SavedCardService, (savedCards) =>
      savedCards.verifyEnrollment(accountId, NexiOrderIdSchema.make(orderId))
    ).pipe(
      Effect.map((status) => ({ status })),
      Effect.provide(SavedCardService.Live)
    );
  },
  (effect, _orderId, locale) =>
    effect.pipe(
      Effect.catchTags(
        savedCardActionErrors(locale, replacementVerificationFailureMessages)
      )
    )
);

/**
 * Removes one of the signed-in linked account's saved cards and revalidates the
 * account pages, so the billing section lists the cards that remain.
 */
const removeCard = Effect.fn("account.saved-card.remove")(
  function* (contractId: typeof NexiContractIdSchema.Type, locale: Locale) {
    yield* requireSavedCardVault();
    const accountId = yield* savedPaymentMethodsAccountId;
    yield* Effect.flatMap(SavedCardService, (savedCards) =>
      savedCards.removeCard(accountId, contractId)
    ).pipe(Effect.provide(SavedCardService.Live));
    yield* Effect.sync(() => revalidatePath(getAccountPath(locale), "layout"));
    return { status: "removed" } as const;
  },
  (effect, _contractId, locale) =>
    effect.pipe(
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

const replaceUnlimitedRenewalCardAction = defineWorkspaceAction(
  {
    operation: "account.saved-card.replace-unlimited-renewal-card",
    schema: replaceUnlimitedRenewalCardSchema,
    logInput: false,
    fallback: m.accountSavedCardGenericError,
  },
  ({ orderId }, { locale }) =>
    startUnlimitedRenewalCardReplacement(orderId, locale)
);

const verifyUnlimitedRenewalCardReplacementAction = defineWorkspaceAction(
  {
    operation: "account.saved-card.verify-unlimited-renewal-card-replacement",
    schema: verifyUnlimitedRenewalCardReplacementSchema,
    logInput: false,
    fallback: m.accountUnlimitedAutoRenewalCardReplacementError,
  },
  ({ orderId }, { locale }) =>
    verifyUnlimitedRenewalCardReplacementForAccount(orderId, locale)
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

export const replaceUnlimitedRenewalCard: typeof replaceUnlimitedRenewalCardAction =
  async (...args: Parameters<typeof replaceUnlimitedRenewalCardAction>) => {
    "use server";
    return await replaceUnlimitedRenewalCardAction(...args);
  };

export const verifyUnlimitedRenewalCardReplacement: typeof verifyUnlimitedRenewalCardReplacementAction =
  async (
    ...args: Parameters<typeof verifyUnlimitedRenewalCardReplacementAction>
  ) => {
    "use server";
    return await verifyUnlimitedRenewalCardReplacementAction(...args);
  };
