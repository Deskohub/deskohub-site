import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import type { DotyposCustomerId } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { betterAuth } from "better-auth";
import { testUtils } from "better-auth/plugins";
import { eq } from "drizzle-orm";
import { Effect, type Layer, Predicate } from "effect";
import type { Pool } from "pg";
import { makeAuthDatabase } from "../../../db/auth-database-client";
import type { WorkspaceDatabase } from "../../../db/database.service";
import type { RootDatabaseClient } from "../../../db/database-client";
import { customerAccounts } from "../../../db/schema";
import { drizzleAuthTables } from "../../../db/schema/auth";
import { ensureCustomerAccount } from "../backend/ensure-customer-account";
import { authOptions } from "./auth-options";
import { parseBetterAuthSecrets } from "./auth-secrets";

interface PreviewCustomerDatabase {
  readonly db: RootDatabaseClient;
  readonly pool: Pool;
  readonly layer: Layer.Layer<WorkspaceDatabase>;
}

// Create the customer through Better Auth on this installation's database.
export async function loginPreviewCustomer(input: {
  readonly origin: string;
  readonly secrets: unknown;
  readonly database: PreviewCustomerDatabase;
  readonly localPart: string;
  readonly linkedCustomer?: DotyposCustomerId;
}) {
  const parsedSecrets = parseBetterAuthSecrets(
    Predicate.isString(input.secrets) ? input.secrets : undefined
  );
  if (parsedSecrets.kind !== "valid") {
    throw new Error(
      "Expected valid signing configuration for the synthetic preview application."
    );
  }
  const auth = betterAuth({
    ...authOptions,
    baseURL: input.origin,
    secrets: parsedSecrets.secrets,
    database: drizzleAdapter(makeAuthDatabase(input.database.pool), {
      provider: "pg",
      schema: drizzleAuthTables,
      schemaName: "auth",
    }),
    logger: { disabled: true },
    plugins: [testUtils()],
  });
  const ctx = await auth.$context;
  const user = ctx.test.createUser({
    email: testEmailAddress(input.localPart),
    name: "",
    emailVerified: true,
    image: null,
  });
  const accountId = customerAccountIdSchema.make(user.id);
  await Effect.runPromise(
    ensureCustomerAccount(accountId).pipe(Effect.provide(input.database.layer))
  );
  if (input.linkedCustomer) {
    await Effect.runPromise(
      input.database.db
        .update(customerAccounts)
        .set({ dotyposCustomerId: input.linkedCustomer })
        .where(eq(customerAccounts.id, accountId))
    );
  }
  await ctx.test.saveUser(user);
  const { headers } = await ctx.test.login({ userId: user.id });
  const cookie = headers.get("cookie");
  if (!cookie) {
    throw new Error("Expected Better Auth test login to issue a session.");
  }
  return { accountId, cookie };
}
