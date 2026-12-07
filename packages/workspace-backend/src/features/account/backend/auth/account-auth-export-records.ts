import { getAuthenticatorName } from "@better-auth/passkey";
import { administrationAgentScope } from "@deskohub/workspace-domain/features/account/agent-scopes";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { customerAgentConsentScopes } from "@deskohub/workspace-domain/features/account/customer-agent-routes";
import { asc, eq } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../../../db/database.service";
import {
  authOauthClient,
  authOauthConsent,
  authPasskey,
} from "../../../../db/schema/auth";
import {
  readLimitSentinel,
  requireWithinReadLimit,
} from "../../../../shared/backend/read-limit";
import { customerAgentClientHost } from "./customer-agent-client-directory.service";

/** A passkey as its owner's data export shows it. */
export type AccountExportPasskey = {
  /** The label the passkey carries, which the customer may have renamed. */
  readonly name: string | null;
  /**
   * The authenticator provider recognized from the passkey's model; null
   * when it isn't recognized.
   */
  readonly provider: string | null;
  /** An ISO instant; null for a row the provider stored without one. */
  readonly createdAt: string | null;
};

/** A connected AI assistant as its owner's data export shows it. */
export type AccountExportConnectedAssistant = {
  /** The assistant's public OAuth client identifier. */
  readonly clientId: string;
  /** The name the assistant gives itself; null when it gives none. */
  readonly name: string | null;
  /** The host the assistant's metadata lives on; null when it has none. */
  readonly host: string | null;
  /** The customer permissions the connection holds. */
  readonly scopes: readonly string[];
  /** Whether the connection may also use administration tools. */
  readonly administration: boolean;
  /** ISO instants; null for a row the provider stored without one. */
  readonly connectedAt: string | null;
  readonly updatedAt: string | null;
};

const toIsoInstant = (value: Date | null) => value?.toISOString() ?? null;

/**
 * The account's passkeys, oldest first; more than `limit` fails with
 * `ReadLimitExceededError`.
 */
const listPasskeys = Effect.fn("AccountAuthExportRecords.passkeys")(
  function* (input: {
    readonly accountId: CustomerAccountId;
    readonly limit: number;
  }) {
    const { db } = yield* WorkspaceDatabase;
    const rows = yield* db
      .select({
        name: authPasskey.name,
        aaguid: authPasskey.aaguid,
        createdAt: authPasskey.createdAt,
      })
      .from(authPasskey)
      .where(eq(authPasskey.userId, input.accountId))
      .orderBy(asc(authPasskey.createdAt), asc(authPasskey.id))
      .limit(readLimitSentinel(input.limit));
    const within = yield* requireWithinReadLimit(rows, input.limit);
    return within.map(
      (row): AccountExportPasskey => ({
        name: row.name,
        provider: getAuthenticatorName(row.aaguid ?? undefined) ?? null,
        createdAt: toIsoInstant(row.createdAt),
      })
    );
  }
);

/**
 * The AI assistants the account connected, administration connections
 * included as the account page lists them, oldest first; more than `limit`
 * fails with `ReadLimitExceededError`.
 */
const listConnectedAssistants = Effect.fn(
  "AccountAuthExportRecords.connectedAssistants"
)(function* (input: {
  readonly accountId: CustomerAccountId;
  readonly limit: number;
}) {
  const { db } = yield* WorkspaceDatabase;
  const rows = yield* db
    .select({
      clientId: authOauthConsent.clientId,
      scopes: authOauthConsent.scopes,
      createdAt: authOauthConsent.createdAt,
      updatedAt: authOauthConsent.updatedAt,
      clientName: authOauthClient.name,
      clientUri: authOauthClient.uri,
    })
    .from(authOauthConsent)
    .leftJoin(
      authOauthClient,
      eq(authOauthClient.clientId, authOauthConsent.clientId)
    )
    .where(eq(authOauthConsent.userId, input.accountId))
    .orderBy(asc(authOauthConsent.createdAt), asc(authOauthConsent.id))
    .limit(readLimitSentinel(input.limit));
  const within = yield* requireWithinReadLimit(rows, input.limit);
  return within.map(
    (row): AccountExportConnectedAssistant => ({
      clientId: row.clientId,
      name: row.clientName?.trim() || null,
      host: customerAgentClientHost(row.clientId, row.clientUri) ?? null,
      scopes: customerAgentConsentScopes.filter((scope) =>
        row.scopes.includes(scope)
      ),
      administration: row.scopes.includes(administrationAgentScope),
      connectedAt: toIsoInstant(row.createdAt),
      updatedAt: toIsoInstant(row.updatedAt),
    })
  );
});

type AccountScope = Parameters<typeof listPasskeys>[0];

interface IAccountAuthExportRecords {
  readonly passkeys: (
    input: AccountScope
  ) => Effect.Effect<
    readonly AccountExportPasskey[],
    Effect.Error<ReturnType<typeof listPasskeys>>
  >;
  readonly connectedAssistants: (
    input: AccountScope
  ) => Effect.Effect<
    readonly AccountExportConnectedAssistant[],
    Effect.Error<ReturnType<typeof listConnectedAssistants>>
  >;
}

/**
 * The account-data-export reads of the records the sign-in provider keeps
 * for an account. They read the provider's tables directly, so the website
 * and the API container, which has no provider session reader, export the
 * same rows; no credential material, token, or client secret is selected.
 */
export class AccountAuthExportRecords extends Context.Service<
  AccountAuthExportRecords,
  IAccountAuthExportRecords
>()("@deskohub/workspace-backend/account/AccountAuthExportRecords") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const database = yield* WorkspaceDatabase;
      const withDatabase = Effect.provideService(WorkspaceDatabase, database);
      return {
        passkeys: (input) => listPasskeys(input).pipe(withDatabase),
        connectedAssistants: (input) =>
          listConnectedAssistants(input).pipe(withDatabase),
      } satisfies IAccountAuthExportRecords;
    })
  );
}
