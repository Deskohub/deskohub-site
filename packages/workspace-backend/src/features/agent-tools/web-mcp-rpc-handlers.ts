import {
  WebMcpCustomerUnauthorized,
  WebMcpPassesClosed,
  WebMcpRpcs,
  WebMcpUnavailable,
} from "@deskohub/workspace-rpc/web-mcp";
import { Effect, Layer, Match } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import { RequestBudget } from "../../shared/backend/request-budget/request-budget.service";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { decideReleaseForCaller } from "../account/auth/caller-release";
import type { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { reservationPaymentAccount } from "../checkout/reopen-payment-page-rpc";
import {
  CoworkPassesReleaseGate,
  CoworkPassesReleaseGateForRun,
} from "../passes/backend/cowork-passes-release-gate";
import { OvernightStayReleaseGate } from "../reservation/backend/overnight-stay-release-gate";
import { OvernightStayReleaseGateForRun } from "../reservation/backend/overnight-stay-release-gate-run";
import {
  BrowserPassAccessDenied,
  prepareBrowserPassQuote,
  requireBrowserPassCustomer,
} from "./browser-pass-preparation";

/** The releases a quote reads, decided for the caller once per call. */
const releaseGates = Layer.unwrap(
  decideReleaseForCaller(
    Effect.gen(function* () {
      return Layer.merge(
        CoworkPassesReleaseGate.fromDecision(
          yield* CoworkPassesReleaseGate.isOpen
        ),
        OvernightStayReleaseGate.fromDecision(
          yield* OvernightStayReleaseGate.isOpen
        )
      );
    }).pipe(
      Effect.provide(
        Layer.merge(
          CoworkPassesReleaseGateForRun,
          OvernightStayReleaseGateForRun
        )
      )
    )
  )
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
    "WebMcp.prepareQuote": ({ input }) =>
      requireBrowserPassCustomer.pipe(
        Effect.flatMap((accountId) =>
          prepareBrowserPassQuote(input, accountId).pipe(
            Effect.provide(SealedStateKeys.Default)
          )
        ),
        Effect.provide(dependencies.pipe(Layer.provideMerge(releaseGates))),
        // Only a denial is the caller's; configuration, sealing, and budget
        // store failures are defects the frontend answers generically, as the
        // local route does.
        Effect.catch((error) =>
          error instanceof BrowserPassAccessDenied
            ? Effect.fail(error)
            : Effect.die(error)
        ),
        orDenial
      ),
  });

/** An account that couldn't be read is the only denial that is a fault. */
const orDenial = answerFailure(
  ({ reason }: BrowserPassAccessDenied) =>
    Match.value(reason).pipe(
      Match.when("passes-closed", () => new WebMcpPassesClosed()),
      Match.when("unauthorized", () => new WebMcpCustomerUnauthorized()),
      Match.when("unavailable", () => new WebMcpUnavailable()),
      Match.exhaustive
    ),
  ({ reason, cause }) => reason !== "unavailable" || cause === undefined
);

export const WebMcpRpcHandlers = makeWebMcpRpcHandlers(callDependencies);
