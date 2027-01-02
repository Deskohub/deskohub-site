import "server-only";

import type { NexiOrderId } from "@deskohub/nexi";
import { Effect, type Layer, Option } from "effect";
import { NextResponse } from "next/server";
import type { Locale } from "@/features/i18n";
import { getLocalizedParamsDecoder } from "@/features/i18n/server/route-params";
import { catchRecoverableCause } from "@/shared/backend/workspace-effect";
import { defineWorkspaceRoute } from "@/shared/backend/workspace-route";
import { publicUrl } from "@/shared/deployment/public-origin";
import { markPrivateResponse } from "@/shared/utils/private-response";
import { CurrentCustomerAccount } from "./backend/current-customer-account";
import { peekLinkedCustomerAccount } from "./backend/linked-customer-account";
import {
  NexiOrderIdSchema,
  SavedCardService,
} from "./backend/saved-card.service";
import type { CustomerAccountId } from "./customer-account";
import {
  hasInstalledPreviewWithoutSavedCards,
  installedPreviewSavedCardUnavailableResponse,
} from "./preview-saved-cards.server";
import {
  getSavedCardFlowPath,
  getSessionExpiredSignInPath,
  getUnlimitedRenewalCardReplacementPath,
  isUnlimitedRenewalCardReplacementOrderId,
} from "./routes";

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

/**
 * The session's linked account, read from its stored link only, or why the
 * route acts for none.
 */
type SessionAccount =
  | { readonly kind: "linked"; readonly accountId: CustomerAccountId }
  | { readonly kind: "signed-out" }
  | { readonly kind: "refused" };

const readSessionAccount = (
  exit: HostedVerificationExit,
  currentAccount: Layer.Layer<CurrentCustomerAccount, unknown>
) =>
  peekLinkedCustomerAccount.pipe(
    Effect.map(
      ({ accountId }): SessionAccount => ({ kind: "linked", accountId })
    ),
    Effect.catchTag("CustomerAccountAccessError", (refusal) =>
      Effect.succeed<SessionAccount>({
        kind: refusal.reason === "unauthenticated" ? "signed-out" : "refused",
      })
    ),
    Effect.provide(currentAccount),
    // Billing reads the session again itself.
    catchRecoverableCause(() =>
      Effect.logError("Saved card return could not read the session", {
        failureCode: "account.saved-card.session-unread",
        exit,
      }).pipe(Effect.as<SessionAccount>({ kind: "refused" }))
    )
  );

const leftPending = (
  exit: HostedVerificationExit,
  fields: Readonly<Record<string, string>>
) =>
  Effect.logWarning("Saved card verification left pending", {
    failureCode: "account.saved-card.unsettled",
    exit,
    ...fields,
  }).pipe(Effect.as("pending" as const));

// The browser always lands on billing: a check that couldn't finish reads as
// pending, and the card listing reconciles the enrollment later.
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
    Effect.catchTags({
      SavedCardError: ({ code }) => leftPending(exit, { errorCode: code }),
      CustomerAccountAccessError: ({ reason }) => leftPending(exit, { reason }),
    }),
    Effect.provide(savedCards),
    catchRecoverableCause(() =>
      Effect.logError("Saved card verification left pending", {
        failureCode: "account.saved-card.settle-unexpected",
        exit,
      }).pipe(Effect.as("pending" as const))
    )
  );

/**
 * Where the customer goes after hosted verification: billing with how a
 * saved-card enrollment ended, or Account passes with an owned replacement
 * order for a second authenticated status check. Unknown orders carry no
 * status. A session that ended meanwhile goes through sign-in first.
 */
const savedCardDestination = Effect.fn("account.savedCardReturn.destination")(
  function* (
    exit: HostedVerificationExit,
    {
      locale,
      orderId,
    }: { readonly locale: Locale; readonly orderId: NexiOrderId },
    layers: Required<SavedCardRouteLayers>
  ) {
    const session = yield* readSessionAccount(exit, layers.currentAccount);
    const isRenewalCardReplacement =
      isUnlimitedRenewalCardReplacementOrderId(orderId);
    if (session.kind === "signed-out") {
      return getSessionExpiredSignInPath(
        locale,
        isRenewalCardReplacement
          ? getUnlimitedRenewalCardReplacementPath(locale, orderId)
          : getSavedCardFlowPath(locale)
      );
    }
    if (session.kind === "refused") {
      return isRenewalCardReplacement
        ? getUnlimitedRenewalCardReplacementPath(locale)
        : getSavedCardFlowPath(locale);
    }
    const outcome = yield* settleEnrollment(
      exit,
      session.accountId,
      orderId,
      layers.savedCards
    );
    if (isRenewalCardReplacement) {
      return getUnlimitedRenewalCardReplacementPath(
        locale,
        outcome === "not_found" ? undefined : orderId
      );
    }
    return getSavedCardFlowPath(
      locale,
      outcome === "not_found" ? undefined : outcome
    );
  }
);

const makeSavedCardRouteGet = (
  exit: HostedVerificationExit,
  layers: SavedCardRouteLayers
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
            onSome: (route) => {
              // The browser may have no app session. Only the authenticated
              // app can settle its enrollment through the customer API.
              const target = new URL(request.url).searchParams.get(
                "returnTarget"
              );
              if (
                (target === "native-app" || target === "web-app") &&
                /^dhcard[0-9a-f]{12}$/.test(route.orderId)
              ) {
                const destination =
                  target === "native-app"
                    ? new URL("deskohub://account/payment-methods")
                    : publicUrl("/app/account/payment-methods", request.url);
                destination.searchParams.set("enrollment", route.orderId);
                if (exit === "cancel")
                  destination.searchParams.set("cancelled", "1");
                return Effect.succeed(
                  markPrivateResponse(NextResponse.redirect(destination))
                );
              }
              if (hasInstalledPreviewWithoutSavedCards()) {
                return Effect.succeed(
                  installedPreviewSavedCardUnavailableResponse()
                );
              }
              return savedCardDestination(exit, route, {
                savedCards: layers.savedCards ?? SavedCardService.Live,
                currentAccount:
                  layers.currentAccount ?? CurrentCustomerAccount.Live,
              }).pipe(
                Effect.map((path) =>
                  markPrivateResponse(
                    NextResponse.redirect(publicUrl(path, request.url))
                  )
                )
              );
            },
          })
        )
      )
  );

/**
 * `GET /[locale]/account/billing/cards/return/[orderId]`: Nexi's hosted card
 * verification returns here. Checks the enrollment for the signed-in account
 * and routes saved-card outcomes to billing or replacement orders to passes.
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
