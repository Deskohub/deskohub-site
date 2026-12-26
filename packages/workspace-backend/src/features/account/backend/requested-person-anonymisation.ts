import { AsyncLocalStorage } from "node:async_hooks";
import type { PersonAnonymisationRequest } from "@deskohub/workspace-rpc";
import { Effect } from "effect";

type Anonymisation = typeof PersonAnonymisationRequest.Type;

// Async-local because Better Auth's hooks run in an Effect run of their own,
// which shares only the request's async context with the exchange. Effect
// restores that context whenever a fiber resumes.
const requests = new AsyncLocalStorage<Anonymisation[]>();

/**
 * Runs `handle` and returns, beside its result, the PostHog person
 * anonymisation it requested, if any.
 */
export const captureRequestedAnonymisation = async <A>(
  handle: () => Promise<A>
) => {
  const requested: Anonymisation[] = [];
  const result = await requests.run(requested, handle);
  return { result, personAnonymisation: requested[0] };
};

const operations = {
  "deleted-account": "account.deletion",
  "withdrawn-account": "account.analytics-withdrawal",
} as const satisfies Record<Anonymisation["reason"], string>;

/**
 * Reports `anonymisation` to the capture it runs in. The reply that carries
 * it can still be lost, so the request is logged, without the account: a
 * request the website never settles would otherwise leave no trace. One
 * outside every capture can't reach the website, and is logged as an error.
 */
export const requestAnonymisation = (anonymisation: Anonymisation) =>
  Effect.suspend(() => {
    const operation = operations[anonymisation.reason];
    const requested = requests.getStore();
    if (!requested) {
      return Effect.logError(
        "PostHog person anonymisation can't be reported to the website.",
        { code: `${operation}.anonymisation-unreported` }
      );
    }
    requested[0] = anonymisation;
    return Effect.logInfo(
      "PostHog person anonymisation requested from the website.",
      { code: `${operation}.anonymisation-requested` }
    );
  });
