import { CustomerAccountSections } from "@deskohub/workspace-backend/features/account/backend/customer-account-sections";
import { CustomerAuthentication } from "@deskohub/workspace-backend/features/account/backend/customer-authentication.service";
import { SavedCardService } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card.service";
import { SavedCardContractRepository } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-contract.repository";
import { settleSavedCardNotification } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-notification";
import { WorkspaceNexiLayer } from "@deskohub/workspace-backend/shared/backend/config/nexi.config";
import { Effect, Layer } from "effect";
import { webhookRoute } from "./webhook-route";

/**
 * The saved cards over the deployment's database and Nexi terminal. Nexi
 * calls without a customer session, and the security token names the account,
 * so the account's section rechecks the account and reads no session.
 */
const savedCardsWithoutSession = SavedCardService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspaceNexiLayer,
      SavedCardContractRepository.Live,
      CustomerAccountSections.ForProvidedAuthentication.pipe(
        Layer.provide(CustomerAuthentication.NoSession)
      )
    )
  )
);

/**
 * `POST /webhooks/nexi/cards`: Nexi's notifications about saved-card
 * enrollments. The services build per delivery, so a missing setting answers
 * 500 and Nexi may deliver again.
 */
export const savedCardWebhookRoutes = (
  savedCards: Layer.Layer<SavedCardService, unknown> = savedCardsWithoutSession
) =>
  webhookRoute({
    path: "/webhooks/nexi/cards",
    operation: "nexiSavedCardWebhook",
    failureMessage: "Saved card webhook processing failed",
    handle: (request) =>
      settleSavedCardNotification(request).pipe(Effect.provide(savedCards)),
  });
