import "server-only";

import { SavedCardService as Capability } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card.service";
import { SavedCardContractRepository } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-contract.repository";
import { Effect, Layer } from "effect";
import { WorkspaceNexiLayer } from "@/shared/backend/config/nexi.config";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import type { SavedCardView } from "../contracts";
import type { CustomerAccountId } from "../customer-account";
import { hasInstalledPreviewWithoutSavedCards } from "../preview-saved-cards.server";
import { CurrentCustomerAccount } from "./current-customer-account";
import { CustomerAccountSections } from "./customer-account-sections";
import { peekLinkedCustomerAccount } from "./linked-customer-account";

export {
  decodeNexiWebhookNotification,
  NexiContractIdSchema,
  NexiOrderIdSchema,
} from "@deskohub/nexi";
export {
  SavedCardError,
  savedCardCancelPath,
  savedCardNotificationPath,
  savedCardReturnPath,
} from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card.service";

/** The account's saved payment cards with the website's own Nexi terminal. */
export class SavedCardService extends Capability {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceNexiLayer,
        SavedCardContractRepository.Live,
        CustomerAccountSections.Live
      )
    )
  );
}

/**
 * A shared Pay link proves no account ownership. Show only the author's
 * masked cards, without making ordinary checkout wait for a provider lookup.
 * Submission checks the chosen contract again under the account lock.
 */
export const loadCheckoutCards = (
  author: CustomerAccountId,
  cards?: Layer.Layer<SavedCardContractRepository, unknown>,
  account?: Layer.Layer<CurrentCustomerAccount, unknown>
): Promise<readonly SavedCardView[]> =>
  hasInstalledPreviewWithoutSavedCards()
    ? Promise.resolve([])
    : Effect.gen(function* () {
        const { accountId } = yield* peekLinkedCustomerAccount;
        if (accountId !== author) return [];
        const repository = yield* SavedCardContractRepository;
        const active = yield* repository.listActiveContracts(accountId);
        return active.map(
          ({ providerContractId, displayCircuit, displaySuffix }) => ({
            contractId: providerContractId,
            ...(displayCircuit && { circuit: displayCircuit }),
            ...(displaySuffix && { suffix: displaySuffix }),
          })
        );
      }).pipe(
        Effect.provide(
          Layer.merge(
            cards ?? SavedCardContractRepository.Live,
            account ?? CurrentCustomerAccount.Live
          )
        ),
        runWorkspaceEffectOrElse("checkout.saved-cards", {
          boundary: "page",
          failureCode: "checkout.saved-cards",
          orElse: () => [],
        })
      );
