import "server-only";

import type { NexiOrderId } from "@deskohub/nexi";
import { catchRecoverableCause } from "@deskohub/workspace-backend/shared/recoverable-cause";
import { Cause, Effect, Layer, Option } from "effect";
import { NextResponse } from "next/server";
import type { Locale } from "@/features/i18n";
import { getLocalizedParamsDecoder } from "@/features/i18n/server/route-params";
import { defineWorkspaceRoute } from "@/shared/backend/workspace-route";
import { publicUrl } from "@/shared/deployment/public-origin";
import { markPrivateResponse } from "@/shared/utils/private-response";
import { CurrentCustomerAccount } from "./backend/current-customer-account";
import {
  NexiOrderIdSchema,
  SavedCardError,
  SavedCardService,
} from "./backend/saved-card.service";
import type { CustomerAccountId } from "./customer-account";
import { getSavedCardFlowPath, getSessionExpiredSignInPath } from "./routes";

/** How the customer left Nexi's hosted card verification. */
type HostedVerificationExit = "return" | "cancel";

type SavedCardRouteContext = {
  readonly params: Promise<{ locale: string; orderId: string }>;
};

/** The capabilities a saved-card route reads; tests replace them. */
type SavedCardRouteLayers = {
  readonly savedCards?: Layer.Layer<SavedCardService, unknown>;
  readonly currentAccount?: Layer.Layer<CurrentCustomerAccount, unknown>;
};

const decodeSavedCardRouteParams = getLocalizedParamsDecoder({
  orderId: NexiOrderIdSchema,
});

const settleEnrollment = (
  exit: HostedVerificationExit,
  accountId: CustomerAccountId,
  orderId: NexiOrderId,
  savedCards: Layer.Layer<SavedCardService, unknown>
) =>
  Effect.flatMap(SavedCardService, (cards) =>
    exit === "return"
      ? cards.verifyEnrollment(accountId, orderId)
      : cards.cancelEnrollment(accountId, orderId)
  ).pipe(
    Effect.provide(savedCards),
    // The browser always lands on billing: a check that couldn't finish reads
    // as pending, and the card listing reconciles the enrollment later.
    catchRecoverableCause((cause) => {
      const error = Option.getOrUndefined(Cause.findErrorOption(cause));
      return Effect.logWarning("Saved card verification left pending", {
        failureCode: "account.saved-card.unsettled",
        exit,
        ...(error instanceof SavedCardError && { errorCode: error.code }),
      }).pipe(Effect.as("pending" as const));
    })
  );

/**
 * Where the customer goes after the hosted verification: billing with how
 * the enrollment ended, billing alone for an order the session's account
 * doesn't own, or sign-in when the session ended meanwhile.
 */
const savedCardDestination = (
  exit: HostedVerificationExit,
  {
    locale,
    orderId,
  }: { readonly locale: Locale; readonly orderId: NexiOrderId },
  layers: Required<SavedCardRouteLayers>
) =>
  Effect.flatMap(
    CurrentCustomerAccount,
    (account) => account.requireActive
  ).pipe(
    Effect.provide(Layer.orDie(layers.currentAccount)),
    Effect.flatMap(({ accountId }) =>
      settleEnrollment(exit, accountId, orderId, layers.savedCards)
    ),
    Effect.map((outcome) =>
      getSavedCardFlowPath(
        locale,
        outcome === "not_found" ? undefined : outcome
      )
    ),
    Effect.catchTag("CustomerAccountAccessError", (refusal) =>
      Effect.succeed(
        refusal.reason === "unauthenticated"
          ? getSessionExpiredSignInPath(locale, getSavedCardFlowPath(locale))
          : getSavedCardFlowPath(locale)
      )
    ),
    // Billing re-reads the session itself.
    catchRecoverableCause(() =>
      Effect.logWarning("Saved card return could not read the session", {
        failureCode: "account.saved-card.session-unread",
        exit,
      }).pipe(Effect.as(getSavedCardFlowPath(locale)))
    )
  );

const makeSavedCardRouteGet = (
  exit: HostedVerificationExit,
  {
    savedCards = SavedCardService.Live,
    currentAccount = CurrentCustomerAccount.Live,
  }: SavedCardRouteLayers
) =>
  defineWorkspaceRoute(
    {
      operation: `account.saved-card.${exit}`,
      // Settling the enrollment may save the card; it finishes without the
      // browser.
      cancellation: "continue-after-disconnect",
      caller: "client",
    },
    (request: Request, { params }: SavedCardRouteContext) =>
      Effect.promise(() => params).pipe(
        Effect.map(decodeSavedCardRouteParams),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.succeed(
                markPrivateResponse(new NextResponse(null, { status: 404 }))
              ),
            onSome: (route) =>
              savedCardDestination(exit, route, {
                savedCards,
                currentAccount,
              }).pipe(
                Effect.map((path) =>
                  markPrivateResponse(
                    NextResponse.redirect(publicUrl(path, request.url))
                  )
                )
              ),
          })
        )
      )
  );

/**
 * `GET /[locale]/account/billing/cards/return/[orderId]`: Nexi's hosted card
 * verification returns here. Checks the enrollment for the signed-in account
 * and redirects to billing with how it ended.
 */
export const makeSavedCardReturnGet = (layers: SavedCardRouteLayers = {}) =>
  makeSavedCardRouteGet("return", layers);

/**
 * `GET /[locale]/account/billing/cards/cancel/[orderId]`: the customer
 * cancelled Nexi's hosted card verification. Settles the enrollment for the
 * signed-in account and redirects to billing with how it ended.
 */
export const makeSavedCardCancelGet = (layers: SavedCardRouteLayers = {}) =>
  makeSavedCardRouteGet("cancel", layers);
