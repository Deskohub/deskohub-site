import "server-only";

import { Effect, Layer } from "effect";
import { cache } from "react";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { CurrentCustomerAccount } from "./backend/current-customer-account";
import { SavedCardService } from "./backend/saved-card.service";
import type { CustomerSavedCards } from "./contracts";

/**
 * Loads the signed-in account's saved payment cards behind the page's
 * runtime edge, once per render, so the billing section can stream them
 * apart from the page. It never fails: any failure, a refused session or
 * Nexi outage included, reads as `failed`. Tests pass fake Layers.
 */
export const loadCustomerSavedCards = cache(
  (
    savedCards: Layer.Layer<SavedCardService, unknown> = SavedCardService.Live,
    account: Layer.Layer<
      CurrentCustomerAccount,
      unknown
    > = CurrentCustomerAccount.Live
  ): Promise<CustomerSavedCards> =>
    Effect.flatMap(CurrentCustomerAccount, (current) => current.requireActive)
      .pipe(
        Effect.flatMap((session) =>
          Effect.flatMap(SavedCardService, (service) =>
            service.listCards(session.accountId)
          )
        ),
        Effect.map((cards): CustomerSavedCards => ({ kind: "loaded", cards })),
        Effect.provide(Layer.merge(savedCards, account))
      )
      .pipe(
        runWorkspaceEffectOrElse("account.saved-cards", {
          boundary: "page",
          failureCode: "account.saved-cards",
          orElse: (): CustomerSavedCards => ({ kind: "failed" }),
        })
      )
);
