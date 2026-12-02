import {
  WebMcpCustomerUnauthorized,
  WebMcpPassesClosed,
  type WebMcpPrepareQuoteRequest,
  WebMcpRpcs,
  WebMcpUnavailable,
} from "@deskohub/workspace-rpc/web-mcp";
import { Effect, Layer, Match } from "effect";
import { RequestBudget } from "../../shared/backend/request-budget/request-budget.service";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import type { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { reservationPaymentAccount } from "../checkout/reopen-payment-page-rpc";
import { CoworkPassesReleaseGate } from "../passes/backend/cowork-passes-release-gate";
import { OvernightStayReleaseGate } from "../reservation/backend/overnight-stay-release-gate";
import {
  BrowserPassAccessDenied,
  prepareBrowserPassQuote,
  requireBrowserPassCustomer,
} from "./browser-pass-preparation";

const releaseGates = ({ release }: typeof WebMcpPrepareQuoteRequest.Type) =>
  Layer.mergeAll(
    CoworkPassesReleaseGate.fromDecision(release.coworkPasses),
    OvernightStayReleaseGate.fromDecision(release.overnight)
  );

// Dotypos and the sealing keys are built when a call first needs them, so the
// API starts without their configuration and a denied call never reads them.
const callDependencies = Layer.merge(
  reservationPaymentAccount,
  RequestBudget.Default
);

/** The handlers over per-call dependencies, which tests replace. */
export const makeWebMcpRpcHandlers = <E, R>(
  dependencies: Layer.Layer<CurrentCustomerAccount | RequestBudget, E, R>
) =>
  WebMcpRpcs.toLayer({
    "WebMcp.prepareQuote": (payload) =>
      requireBrowserPassCustomer.pipe(
        Effect.flatMap((accountId) =>
          prepareBrowserPassQuote(payload.input, accountId).pipe(
            Effect.provide(SealedStateKeys.Default)
          )
        ),
        Effect.provide(
          dependencies.pipe(Layer.provideMerge(releaseGates(payload)))
        ),
        // Only a denial is the caller's; configuration, sealing, and budget
        // store failures are defects the frontend answers generically, as the
        // local route does.
        Effect.catch((error) =>
          error instanceof BrowserPassAccessDenied
            ? Effect.fail(toDenial(error.reason))
            : Effect.die(error)
        )
      ),
  });

const toDenial = (reason: BrowserPassAccessDenied["reason"]) =>
  Match.value(reason).pipe(
    Match.when("passes-closed", () => new WebMcpPassesClosed()),
    Match.when("unauthorized", () => new WebMcpCustomerUnauthorized()),
    Match.when("unavailable", () => new WebMcpUnavailable()),
    Match.exhaustive
  );

export const WebMcpRpcHandlers = makeWebMcpRpcHandlers(callDependencies);
