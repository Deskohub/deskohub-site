import "server-only";

import { listCheckoutSavedCards } from "@deskohub/workspace-backend/features/account/backend/saved-card/checkout-saved-cards";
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

/** The author's saved cards for the Pay page; any failure shows none. */
export const loadCheckoutCards = (
  author: CustomerAccountId,
  cards?: Layer.Layer<SavedCardContractRepository, unknown>,
  account?: Layer.Layer<CurrentCustomerAccount, unknown>
): Promise<readonly SavedCardView[]> =>
  hasInstalledPreviewWithoutSavedCards()
    ? Promise.resolve([])
    : listCheckoutSavedCards(author).pipe(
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
