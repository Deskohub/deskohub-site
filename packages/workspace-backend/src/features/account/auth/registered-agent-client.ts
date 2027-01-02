import { isCimdClientIdUrlCandidate } from "@better-auth/cimd";
import { and, eq } from "drizzle-orm";
import { Clock, Effect, Option } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { authOauthClient } from "../../../db/schema/auth";
import { publicCustomerAgentClient } from "../backend/auth/customer-agent-client-directory.service";
import { customerAgentMetadataStaleSeconds } from "./customer-agent-authorization-server";

/**
 * Authorization resolves URL clients before opening the consent page.
 * Better Auth's client resolver may fetch and persist metadata even on
 * a read. Only display the existing record from this installation.
 */
export const registeredAgentClient = Effect.fnUntraced(function* (
  clientId: string
) {
  const { db } = yield* WorkspaceDatabase;
  const [row] = yield* db
    .select({
      name: authOauthClient.name,
      uri: authOauthClient.uri,
      discovery: authOauthClient.clientDiscoveryId,
      updatedAt: authOauthClient.updatedAt,
    })
    .from(authOauthClient)
    .where(
      and(
        eq(authOauthClient.clientId, clientId),
        eq(authOauthClient.disabled, false)
      )
    )
    .limit(1);
  if (!row) return Option.none();
  const urlClient = isCimdClientIdUrlCandidate(clientId);
  if (urlClient || row.discovery === "cimd") {
    if (!urlClient || row.discovery !== "cimd" || !row.updatedAt)
      return Option.none();
    // A refused document is marked with the epoch by the provider.
    const age = (yield* Clock.currentTimeMillis) - row.updatedAt.getTime();
    if (
      !Number.isFinite(age) ||
      age < 0 ||
      age > customerAgentMetadataStaleSeconds * 1000
    )
      return Option.none();
  }
  return publicCustomerAgentClient({
    client_id: clientId,
    client_name: row.name ?? undefined,
    client_uri: row.uri ?? undefined,
  });
});
