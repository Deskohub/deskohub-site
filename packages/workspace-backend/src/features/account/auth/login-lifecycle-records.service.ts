import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer } from "effect";
import type { SqlError } from "effect/sql";
import { WorkspaceDatabase } from "../../../db/database.service";
import { claimEntryPackGifts } from "../../passes/backend/claim-entry-pack-gifts";
import { revokeUnconsentedAgentTokens } from "../backend/auth/administration-agent-access";
import {
  dateAccountFromLogin,
  ensureCustomerAccount,
} from "../backend/ensure-customer-account";
import { captureAccountLocalePreference } from "./customer-locale-preference";

interface ILoginLifecycleRecords {
  /**
   * Creates the durable customer account of a login Better Auth is about to
   * insert, before the insert.
   */
  readonly createCustomerAccount: (
    accountId: CustomerAccountId
  ) => Effect.Effect<void, EffectDrizzleQueryError>;
  /**
   * Sets the locale preference of an account that has none, never
   * overwriting a saved one. Every sign-in captures it from the callback
   * locale for accounts that predate the preference.
   */
  readonly captureLocalePreference: (
    accountId: CustomerAccountId,
    locale: Locale
  ) => Effect.Effect<void, EffectDrizzleQueryError>;
  /**
   * Dates the account from its login's creation instant, which the first
   * verified sign-in sets. A login provisioned for a gift recipient exists
   * before its owner ever signs in, and that isn't a sign-up. An existing
   * customer's account keeps its date.
   */
  readonly dateAccountFromLogin: (
    accountId: CustomerAccountId
  ) => Effect.Effect<void, EffectDrizzleQueryError>;
  /** Claims pending gifts issued before this account's verified sign-in. */
  readonly recordEntryPackGiftSignIn: (
    accountId: CustomerAccountId,
    signedInAt: Temporal.Instant
  ) => Effect.Effect<void, EffectDrizzleQueryError>;
  /**
   * Deletes an agent's tokens that carry a protected scope although
   * its consent no longer names it, after every accepted consent.
   */
  readonly revokeUnconsentedAgentTokens: (input: {
    readonly accountId: CustomerAccountId;
    readonly clientId: string;
  }) => Effect.Effect<unknown, EffectDrizzleQueryError | SqlError.SqlError>;
}

/**
 * The Workspace records Better Auth's hooks keep in step with a login: its
 * durable customer account, its captured locale preference, and the agent
 * tokens a narrowed consent no longer covers.
 */
export class LoginLifecycleRecords extends Context.Service<
  LoginLifecycleRecords,
  ILoginLifecycleRecords
>()("@deskohub-workspace/account/LoginLifecycleRecords") {
  static Default = Layer.effect(
    this,
    Effect.map(WorkspaceDatabase, (database) => {
      const onDatabase = Effect.provideService(WorkspaceDatabase, database);
      return {
        createCustomerAccount: (accountId) =>
          ensureCustomerAccount(accountId).pipe(onDatabase),
        captureLocalePreference: (accountId, locale) =>
          captureAccountLocalePreference(accountId, locale).pipe(onDatabase),
        dateAccountFromLogin: (accountId) =>
          dateAccountFromLogin(accountId).pipe(onDatabase),
        recordEntryPackGiftSignIn: (accountId, signedInAt) =>
          claimEntryPackGifts(accountId, signedInAt).pipe(onDatabase),
        revokeUnconsentedAgentTokens: (input) =>
          revokeUnconsentedAgentTokens(input).pipe(onDatabase),
      };
    })
  );
}
