import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { Context, Effect, Layer } from "effect";

export interface IAnalyticsPersonAnonymisation {
  /**
   * Schedules, after the response, deletion of a deleted account's PostHog
   * person; events stay. Never fails.
   */
  readonly anonymiseDeletedAccount: (
    accountId: CustomerAccountId
  ) => Effect.Effect<void>;
  /**
   * Schedules, after the response, deletion of the account's PostHog person,
   * skipped at dispatch once the account's current analytics decision is no
   * longer a withdrawal; events stay. Never fails.
   */
  readonly anonymiseWithdrawnAccount: (
    accountId: CustomerAccountId
  ) => Effect.Effect<void>;
}

/**
 * Deletes an account's PostHog person profile and keeps its events. The
 * website implements it; the backend only requests it.
 */
export class AnalyticsPersonAnonymisation extends Context.Service<
  AnalyticsPersonAnonymisation,
  IAnalyticsPersonAnonymisation
>()("@deskohub-workspace/account/AnalyticsPersonAnonymisation") {
  /**
   * The container's: it sends nothing, because the website anonymises the
   * person once the deletion RPC answers that it requested anonymisation.
   * A request-based container can't run work after its response, and it
   * holds no PostHog person privacy key.
   */
  static DeferredToWebsite = Layer.succeed(this, {
    anonymiseDeletedAccount: () => Effect.void,
    anonymiseWithdrawnAccount: () => Effect.void,
  });
}
