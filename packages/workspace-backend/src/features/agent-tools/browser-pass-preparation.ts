import {
  type CustomerAccountId,
  isCustomerAccountRefusal,
} from "@deskohub/workspace-domain/features/account/customer-account";
import {
  type AgentToolError,
  getAgentToolErrorMessage,
} from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import { getRequestedAgentToolLocale } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-locale";
import { Data, Effect, type Schema } from "effect";
import { logUnavailableFailure } from "../../shared/answer-unavailable";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CoworkPassesReleaseGate } from "../passes/backend/cowork-passes-release-gate";
import { spendBrowserCallBudget } from "./agent-tool-call-budget";
import { getBrowserPassPreparationQuote } from "./get-quote";

/**
 * Why the mounted WebMCP form may not prepare a quote: pass funding is
 * closed, the caller has no active account, or the account can't be read.
 */
export class BrowserPassAccessDenied extends Data.TaggedError(
  "BrowserPassAccessDenied"
)<{
  readonly reason: "passes-closed" | "unauthorized" | "unavailable";
  /** The failed account read; the account's own refusal has none. */
  readonly cause?: unknown;
}> {}

/** The active customer account behind the browser session. */
export const requireBrowserPassCustomer = Effect.gen(function* () {
  if (!(yield* CoworkPassesReleaseGate.isOpen)) {
    return yield* new BrowserPassAccessDenied({ reason: "passes-closed" });
  }
  const account = yield* CurrentCustomerAccount;
  return yield* account.requireActive.pipe(
    Effect.map((session) => session.accountId),
    Effect.catchTag("CustomerAccountAccessError", (error) =>
      Effect.fail(
        new BrowserPassAccessDenied({
          reason:
            error.reason === "unavailable" ? "unavailable" : "unauthorized",
          ...(!isCustomerAccountRefusal(error) && { cause: error }),
        })
      )
    )
  );
});

/**
 * Spends the account's browser call budget and prepares the funded quote.
 * A refused call answers the tool's error result in the requested locale;
 * the quote tool never reports an administration failure.
 */
export const prepareBrowserPassQuote = Effect.fn(
  "agentTools.prepareBrowserPassQuote"
)((input: Schema.Json, accountId: CustomerAccountId) =>
  spendBrowserCallBudget(accountId, { name: "get_quote" }).pipe(
    Effect.andThen(getBrowserPassPreparationQuote(input)),
    Effect.map((quote) => ({ _tag: "Quoted" as const, quote })),
    Effect.catchTag("AgentToolError", (error: AgentToolError) => {
      const { details } = error;
      if (details.code === "administration_failed") return Effect.die(error);
      // The tool's result says that a service failed but not why.
      const logged =
        details.code === "service_unavailable"
          ? logUnavailableFailure(details.code, error)
          : Effect.void;
      return Effect.as(logged, {
        _tag: "Refused" as const,
        error: {
          ...details,
          message: getAgentToolErrorMessage(
            details,
            getRequestedAgentToolLocale(input)
          ),
        },
      });
    })
  )
);
