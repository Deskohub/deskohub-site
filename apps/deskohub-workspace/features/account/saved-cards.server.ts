import "server-only";

import { Effect, Layer } from "effect";
import { cache } from "react";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { CurrentCustomerAccount } from "./backend/current-customer-account";
import { peekLinkedCustomerAccount } from "./backend/linked-customer-account";
import { SavedCardService } from "./backend/saved-card.service";
import type { CustomerSavedCards } from "./contracts";
import { hasInstalledPreviewWithoutSavedCards } from "./preview-saved-cards.server";

/**
 * Loads the signed-in linked account's saved payment cards behind the
 * page's runtime edge, once per render, so the billing section can stream
 * them apart from the page. It never fails: any failure, a refused account
 * or Nexi outage included, reads as `failed`. Tests pass fake Layers.
 */
export const loadCustomerSavedCards = cache(
  (
    savedCards?: Layer.Layer<SavedCardService, unknown>,
    account?: Layer.Layer<CurrentCustomerAccount, unknown>
  ): Promise<CustomerSavedCards> =>
    hasInstalledPreviewWithoutSavedCards()
      ? Promise.resolve({ kind: "failed" })
      : peekLinkedCustomerAccount.pipe(
          Effect.flatMap((linked) =>
            Effect.flatMap(SavedCardService, (service) =>
              service.listCards(linked.accountId)
            )
          ),
          Effect.map(
            (cards): CustomerSavedCards => ({ kind: "loaded", cards })
          ),
          Effect.provide(
            Layer.merge(
              savedCards ?? SavedCardService.Live,
              account ?? CurrentCustomerAccount.Live
            )
          ),
          runWorkspaceEffectOrElse("account.saved-cards", {
            boundary: "page",
            failureCode: "account.saved-cards",
            orElse: (): CustomerSavedCards => ({ kind: "failed" }),
          })
        )
);
