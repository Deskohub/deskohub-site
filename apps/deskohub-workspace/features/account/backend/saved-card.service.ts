import "server-only";

import { SavedCardService as Capability } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card.service";
import { SavedCardContractRepository } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-contract.repository";
import { Layer } from "effect";
import { WorkspaceNexiLayer } from "@/shared/backend/config/nexi.config";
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
