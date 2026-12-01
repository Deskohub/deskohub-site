import {
  WebMcpCustomerUnauthorized,
  WebMcpPassesClosed,
  type WebMcpPrepareQuoteRequest,
  WebMcpRpcs,
  WebMcpUnavailable,
} from "@deskohub/workspace-rpc/web-mcp";
import { Effect, Layer, Match, Predicate } from "effect";
import { RequestBudget } from "../../shared/backend/request-budget/request-budget.service";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerDotyposAdapter } from "../account/backend/customer-dotypos-adapter.service";
import { checkoutAccountAuthentication } from "../checkout/checkout-discount-runtime";
import { OfficeReleaseGate } from "../office/backend/office-release-gate";
import { CoworkPassesReleaseGate } from "../passes/backend/cowork-passes-release-gate";
import { OvernightStayReleaseGate } from "../reservation/backend/overnight-stay-release-gate";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { TeamTableReleaseGate } from "../team-table/backend/team-table-release-gate";
import {
  type BrowserPassAccessDenied,
  prepareBrowserPassQuote,
  requireBrowserPassCustomer,
} from "./browser-pass-preparation";

const releaseGates = ({ release }: typeof WebMcpPrepareQuoteRequest.Type) => {
  const decided = (open: boolean) => ({
    isOpen: Effect.succeed(open),
    decision: Effect.succeed(open),
  });
  return Layer.mergeAll(
    Layer.succeed(CoworkPassesReleaseGate, decided(release.coworkPasses)),
    Layer.succeed(OfficeReleaseGate, decided(release.office)),
    Layer.succeed(TeamTableReleaseGate, decided(release.teamTable)),
    Layer.succeed(OvernightStayReleaseGate, decided(release.overnight))
  );
};

// Built per call, so the API starts without Dotypos configuration.
const customerAccount = CurrentCustomerAccount.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      CustomerAccountSections.Default,
      CustomerDotyposAdapter.Default,
      ReviewAccounts.Default
    ).pipe(
      Layer.provideMerge(CustomerAccountLinkRepository.Default),
      Layer.provideMerge(checkoutAccountAuthentication),
      Layer.provideMerge(ContainerDotypos)
    )
  )
);

const callDependencies = Layer.mergeAll(
  customerAccount,
  RequestBudget.Live,
  SealedStateKeys.Default
);

/** The handlers over per-call dependencies, which tests replace. */
export const makeWebMcpRpcHandlers = <E, R>(
  dependencies: Layer.Layer<Layer.Success<typeof callDependencies>, E, R>
) =>
  WebMcpRpcs.toLayer({
    "WebMcp.prepareQuote": (payload) =>
      requireBrowserPassCustomer.pipe(
        Effect.flatMap((accountId) =>
          prepareBrowserPassQuote(payload.input, accountId)
        ),
        Effect.provide(
          dependencies.pipe(Layer.provideMerge(releaseGates(payload)))
        ),
        // Only a denial is the caller's; configuration, sealing, and budget
        // store failures are defects the frontend answers generically, as the
        // local route does.
        Effect.catch((error) =>
          Predicate.isTagged(error, "BrowserPassAccessDenied")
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
