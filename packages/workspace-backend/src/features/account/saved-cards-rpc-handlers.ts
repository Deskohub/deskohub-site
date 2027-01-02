import { NexiContractIdSchema, NexiOrderIdSchema } from "@deskohub/nexi";
import {
  CustomerAccountAccessError,
  isCustomerAccountRefusal,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { isUnlimitedRenewalCardReplacementOrderId } from "@deskohub/workspace-domain/features/account/renewal-card-replacement";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import {
  Caller,
  type CheckoutSavedCardsRequest,
  SavedCardRefused,
  SavedCardsRpcs,
} from "@deskohub/workspace-rpc";
import { Data, Effect, Layer } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import { runToCompletion } from "../../shared/backend/run-to-completion";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { WorkspaceHost } from "../../shared/workspace-host";
import { getSavedCardPayer } from "../checkout/backend/checkout/order-payment-methods";
import { PayState } from "../checkout/backend/checkout/pay-state";
import { HeldCheckout } from "../checkout/backend/checkout/payable-checkout.service";
import { PaymentAttemptRepository } from "../checkout/backend/repositories/payment-attempt.repository";
import { checkoutAccountAuthentication } from "../checkout/checkout-discount-runtime";
import {
  logCheckoutRefusal,
  orPayStateRejected,
} from "../checkout/checkout-refusal";
import {
  ContainerCurrentAccount,
  ContainerSavedCards,
} from "../customer-api/container-customer-account";
import { accountAccessRefused } from "./account-rpc-handlers";
import { decideReleaseForCaller } from "./auth/caller-release";
import { SavedPaymentMethodsReleaseGate } from "./backend/account-release-gates";
import { SavedPaymentMethodsReleaseGateForRun } from "./backend/account-release-gates-run";
import type { CurrentCustomerAccount } from "./backend/current-customer-account";
import { peekLinkedCustomerAccount } from "./backend/linked-customer-account";
import { listCheckoutSavedCards } from "./backend/saved-card/checkout-saved-cards";
import { withPreviewDisabledSavedCards } from "./backend/saved-card/preview-saved-card";
import {
  SavedCardEnrollmentRepeatedError,
  SavedCardError,
  SavedCardService,
} from "./backend/saved-card/saved-card.service";
import { SavedCardContractRepository } from "./backend/saved-card/saved-card-contract.repository";
import { customerApiHost } from "./customer-api-host";

/** What the saved-card handlers run against; tests provide their own. */
type SavedCardsRpcDependencies<EAccount, RAccount, ECards, RCards> = {
  readonly currentAccount: Layer.Layer<
    CurrentCustomerAccount,
    EAccount,
    RAccount
  >;
  /** Built only for an admitted call, so settings never hide a refusal. */
  readonly savedCards: Layer.Layer<SavedCardService, ECards, RCards>;
};

/**
 * Only a host that states it is ordinary has a card vault: an installed
 * preview takes simulated payments. `customerApiHost` has already refused a
 * host that can't prove what it states.
 */
const hasCardVault = Effect.map(WorkspaceHost, (kind) => kind === "ordinary");

const savedCardsReleased = decideReleaseForCaller(
  SavedPaymentMethodsReleaseGate.isOpen.pipe(
    Effect.provide(SavedPaymentMethodsReleaseGateForRun)
  )
);

/** This host or this caller's release has no saved cards to offer. */
class SavedCardsWithheldError extends Data.TaggedError(
  "SavedCardsWithheldError"
) {}

const orWithheld = <R>(available: Effect.Effect<boolean, never, R>) =>
  Effect.filterOrFail(
    available,
    (open) => open,
    () => new SavedCardsWithheldError()
  );
const requireCardVault = orWithheld(hasCardVault);
const requireSavedCardsRelease = orWithheld(savedCardsReleased);

const savedCardAnswer = (error: { readonly _tag: string }) => {
  if (error instanceof CustomerAccountAccessError) {
    return accountAccessRefused(error);
  }
  if (error instanceof SavedCardEnrollmentRepeatedError) {
    return new SavedCardRefused({ code: "already_started" });
  }
  return new SavedCardRefused({
    code: error instanceof SavedCardError ? error.code : "unavailable",
  });
};

const isSavedCardRefusal = (error: { readonly _tag: string }): boolean =>
  error instanceof SavedCardsWithheldError ||
  error instanceof SavedCardEnrollmentRepeatedError ||
  (error instanceof SavedCardError &&
    (error.code === "enrollment_limit" ||
      isCustomerAccountRefusal(error.cause))) ||
  isCustomerAccountRefusal(error);

/** Words every failure but a crash, and logs the ones that are faults. */
const orSavedCardRefused = answerFailure(savedCardAnswer, isSavedCardRefusal);

/** The saved-card service's writes expire no tag the website caches by. */
const noInvalidation = <A>(result: A) => ({ result, invalidated: [] });

const heldCheckout = HeldCheckout.Default.pipe(
  Layer.provide(
    Layer.merge(PaymentAttemptRepository.Default, SealedStateKeys.Default)
  )
);

/**
 * The account whose saved cards may pay for the Pay state's order, if any.
 * The payment page confirms the order in Dotypos itself and the submission
 * does again, so this asks only Workspace's own records. An order that can't
 * be paid now has no payer; one that can't be read fails.
 */
const readSavedCardPayer = Effect.fnUntraced(function* (
  payState: (typeof CheckoutSavedCardsRequest.Type)["payState"]
) {
  const { locale } = yield* Caller;
  const state = yield* PayState.open(payState, { locale }).pipe(
    Effect.provide(SealedStateKeys.Default),
    orPayStateRejected
  );
  return yield* HeldCheckout.pipe(
    Effect.flatMap((checkout) => checkout.confirm(state)),
    Effect.map((reservation) => getSavedCardPayer({ reservation, state })),
    Effect.catchTag("CheckoutUnavailableError", (error) =>
      Effect.as(logCheckoutRefusal(error), undefined)
    ),
    Effect.provide(heldCheckout),
    orSavedCardRefused
  );
});

export const makeSavedCardsRpcHandlers = <
  EAccount extends { readonly _tag: string },
  RAccount,
  ECards extends { readonly _tag: string },
  RCards,
>({
  currentAccount,
  savedCards,
}: SavedCardsRpcDependencies<EAccount, RAccount, ECards, RCards>) => {
  // A card verification or removal the provider has begun is settled even if
  // the website stops waiting. Listing settles verifications too.
  const withSavedCards = <A, E>(
    use: (cards: SavedCardService["Service"]) => Effect.Effect<A, E>
  ) =>
    runToCompletion(
      Effect.flatMap(SavedCardService, use).pipe(Effect.provide(savedCards))
    );

  const linkedAccount = requireCardVault.pipe(
    Effect.andThen(peekLinkedCustomerAccount),
    Effect.provide(currentAccount)
  );
  /** A renewal card stays replaceable while saved cards are withheld. */
  const releasedAccount = Effect.tap(
    linkedAccount,
    () => requireSavedCardsRelease
  );

  return SavedCardsRpcs.toLayer(
    SavedCardsRpcs.of({
      "SavedCards.list": () =>
        releasedAccount.pipe(
          Effect.flatMap(({ accountId }) =>
            withSavedCards((cards) => cards.listCards(accountId))
          ),
          orSavedCardRefused
        ),
      "SavedCards.startEnrollment": Effect.fnUntraced(function* ({
        requestId,
      }) {
        const { locale } = yield* Caller;
        const { accountId } = yield* releasedAccount;
        const { hostedPage } = yield* withSavedCards((cards) =>
          cards.startEnrollmentOnce(accountId, locale, requestId)
        );
        return noInvalidation({ hostedPage });
      }, orSavedCardRefused),
      "SavedCards.startReplacement": Effect.fnUntraced(function* ({
        orderId,
        requestId,
      }) {
        const { locale } = yield* Caller;
        const { accountId } = yield* linkedAccount;
        const { hostedPage } = yield* withSavedCards((cards) =>
          cards.startEnrollmentOnce(
            accountId,
            locale,
            requestId,
            orderIdSchema.make(orderId)
          )
        );
        return noInvalidation({ hostedPage });
      }, orSavedCardRefused),
      "SavedCards.verifyReplacement": Effect.fnUntraced(function* ({
        orderId,
      }) {
        const { accountId } = yield* linkedAccount;
        if (!isUnlimitedRenewalCardReplacementOrderId(orderId)) {
          return noInvalidation({ status: "not_found" as const });
        }
        const status = yield* withSavedCards((cards) =>
          cards.verifyEnrollment(accountId, NexiOrderIdSchema.make(orderId))
        );
        return noInvalidation({ status });
      }, orSavedCardRefused),
      "SavedCards.settleEnrollment": Effect.fnUntraced(function* ({
        exit,
        orderId: requested,
      }) {
        const { accountId } = yield* linkedAccount;
        const orderId = NexiOrderIdSchema.make(requested);
        const status = yield* withSavedCards((cards) =>
          exit === "return"
            ? cards.verifyEnrollment(accountId, orderId)
            : cards.cancelEnrollment(accountId, orderId)
        ).pipe(
          // The session was admitted, so the customer isn't signed out: the
          // verification only stays open.
          Effect.mapError((cause) =>
            cause instanceof CustomerAccountAccessError
              ? new SavedCardError({ code: "unavailable", cause })
              : cause
          )
        );
        return noInvalidation({ status });
      }, orSavedCardRefused),
      "SavedCards.remove": Effect.fnUntraced(function* ({ contractId }) {
        const { accountId } = yield* releasedAccount;
        yield* withSavedCards((cards) =>
          cards.removeCard(accountId, NexiContractIdSchema.make(contractId))
        );
        return noInvalidation({ status: "removed" as const });
      }, orSavedCardRefused),
      "SavedCards.checkoutCards": Effect.fnUntraced(function* ({ payState }) {
        if (!(yield* hasCardVault)) return [];
        const payer = yield* readSavedCardPayer(payState);
        if (payer === undefined) return [];
        return yield* Effect.gen(function* () {
          if (!(yield* savedCardsReleased)) return [];
          return yield* listCheckoutSavedCards(payer);
        }).pipe(
          Effect.provide(
            Layer.merge(currentAccount, SavedCardContractRepository.Default)
          ),
          // A signed-out visitor pays the shared link without saved cards.
          Effect.catchIf(isCustomerAccountRefusal, () => Effect.succeed([])),
          orSavedCardRefused
        );
      }),
    })
  ).pipe(Layer.merge(customerApiHost));
};

export const SavedCardsRpcHandlers = makeSavedCardsRpcHandlers({
  currentAccount: ContainerCurrentAccount.pipe(
    Layer.provide(checkoutAccountAuthentication)
  ),
  savedCards: withPreviewDisabledSavedCards(
    ContainerSavedCards.pipe(Layer.provide(checkoutAccountAuthentication))
  ),
});
