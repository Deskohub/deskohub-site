import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import {
  type CloudinaryPublicId,
  CloudinaryPublicIdSchema,
} from "@deskohub/cloudinary";
import {
  appendCustomerProvisioningMarker,
  DotyposCustomerSchema,
  DotyposService,
  FindCustomerResult,
} from "@deskohub/dotypos";
import { NexiService } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import {
  CallerContextLive,
  RequireCustomerLive,
} from "@deskohub/workspace-backend";
import { AccountRpcHandlers } from "@deskohub/workspace-backend/features/account/account-rpc-handlers";
import { AccountDeletionAuthority } from "@deskohub/workspace-backend/features/account/auth/delete-account-endpoint";
import { WorkspaceSessionAuthority } from "@deskohub/workspace-backend/features/account/auth/rpc-session";
import { makeContainerAccountDeletion } from "@deskohub/workspace-backend/features/account/backend/container-account-deletion";
import { CustomerAccountDeletionService } from "@deskohub/workspace-backend/features/account/backend/customer-account-deletion";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { CloudinaryService } from "@deskohub/workspace-backend/shared/cloudinary";
import { AccountRpcs, layerCallerContextClient } from "@deskohub/workspace-rpc";
import { eq } from "drizzle-orm";
import { ConfigProvider, Effect, Layer, Option, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { customerAccounts } from "@/db/schema";
import { authUser } from "@/db/schema/auth";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

const testDatabase = await connectWorkspacePostgresTestDatabase();
const database = () => requireTestDatabase(testDatabase);

const clearingCookie =
  "__Secure-better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax";

const databaseLayer = () =>
  Layer.mergeAll(
    Layer.succeed(WorkspaceDatabase, WorkspaceDatabase.make(database().db)),
    WorkspaceDatabaseAdvisoryLock.makeLayer(database().databasePool)
  );

/**
 * Cloudinary records the assets it destroys; Dotypos is never reached, as
 * the account has no linked customer.
 */
const stubProviders = (
  destroyed: CloudinaryPublicId[],
  dotypos: Partial<DotyposService["Service"]> = {}
) =>
  Layer.mergeAll(
    Layer.mock(CloudinaryService)({
      destroyAsset: (publicId) => {
        destroyed.push(publicId);
        return Effect.succeed("not-found" as const);
      },
      deleteResourcesByPublicIdPrefix: () => Effect.void,
    }),
    Layer.mock(DotyposService)(dotypos),
    Layer.mock(NexiService)({})
  );

/** A preview container bound to a website commit. */
const previewContainerConfig = ConfigProvider.layer(
  ConfigProvider.fromEnvRecord({
    ...Object.fromEntries(
      Object.entries(process.env).flatMap(([key, value]) =>
        value === undefined ? [] : [[key, value]]
      )
    ),
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PREVIEW_COMMIT_SHA: "synthetic-commit",
  })
);

describe.skipIf(!testDatabase)(
  "Container account deletion on disposable Postgres",
  () => {
    test.each(["create", "reactivation"] as const)(
      "a lost %s response waits for evidence, then expires the proven profile on retry",
      async (operation) => {
        const accountId = customerAccountIdSchema.make(crypto.randomUUID());
        const email = testEmailAddress(`pending-${accountId}`);
        const id = crypto.randomUUID();
        const customer = DotyposCustomerSchema.make({
          id: "61901",
          _cloudId: "cloud",
          email,
          firstName: "Ada",
          points: "0",
          flags: "0",
          deleted: false,
          display: true,
        });
        const { db } = database();
        await Effect.runPromise(
          workspaceFixtures(db).account("pending-deletion", {
            id: accountId,
            email,
            verified: true,
          })
        );
        await Effect.runPromise(
          db
            .update(customerAccounts)
            .set({
              provisioningId: id,
              pendingDotyposCustomerId:
                operation === "create" ? null : customer.id,
            })
            .where(eq(customerAccounts.id, accountId))
        );
        let visible = customer;
        const expired: string[] = [];
        const destroyed: CloudinaryPublicId[] = [];
        const providers = stubProviders(destroyed, {
          getCustomer: () => Effect.succeed(Option.some(visible)),
          findCustomer: () =>
            Effect.succeed(
              FindCustomerResult.Matched({
                customer: visible,
                matches: [visible],
              })
            ),
          expireCustomer: (customerId) => {
            expired.push(customerId);
            return Effect.succeed(
              Option.some({ ...visible, expireDate: "2020-01-01T00:00:00Z" })
            );
          },
        });
        const attempt = () =>
          Effect.runPromise(
            Effect.flatMap(CustomerAccountDeletionService, (deletion) =>
              deletion.requestDeletion(accountId)
            ).pipe(
              Effect.provide(
                makeContainerAccountDeletion(providers).pipe(
                  Layer.provide(databaseLayer())
                )
              ),
              Effect.provide(previewContainerConfig),
              Effect.result
            )
          );
        const state = () =>
          Effect.runPromise(
            db
              .select({
                marked: authUser.deletionRequestedAt,
                deleted: customerAccounts.deletedAt,
                intent: customerAccounts.provisioningId,
                reserved: customerAccounts.pendingDotyposCustomerId,
              })
              .from(customerAccounts)
              .innerJoin(authUser, eq(authUser.id, customerAccounts.id))
              .where(eq(customerAccounts.id, accountId))
          );
        expect((await attempt())._tag).toBe("Failure");
        expect(await state()).toMatchObject([
          { marked: expect.any(Date), deleted: null, intent: id },
        ]);
        expect(expired).toEqual([]);
        expect(destroyed).toEqual([]);
        visible = {
          ...customer,
          internalNote: appendCustomerProvisioningMarker("", id),
        };
        expect((await attempt())._tag).toBe("Success");
        expect(expired).toEqual([customer.id]);
        expect(await state()).toMatchObject([
          { deleted: expect.anything(), intent: null, reserved: null },
        ]);
      }
    );

    test("tombstones the account and requests the website's PostHog person anonymisation", async () => {
      const accountId = customerAccountIdSchema.make(crypto.randomUUID());
      const email = testEmailAddress(`container-del-${accountId}`);
      await Effect.runPromise(
        workspaceFixtures(database().db).account("container-deletion", {
          id: accountId,
          email,
          verified: true,
        })
      );
      const destroyed: CloudinaryPublicId[] = [];

      // Better Auth's delete-user call runs the container's beforeDelete
      // deletion, as the container's Better Auth does.
      const authority = Layer.succeed(AccountDeletionAuthority, {
        deleteUser: () =>
          Effect.runPromise(
            Effect.flatMap(CustomerAccountDeletionService, (deletion) =>
              deletion.requestDeletion(accountId)
            ).pipe(
              Effect.provide(
                makeContainerAccountDeletion(stubProviders(destroyed)).pipe(
                  Layer.provide(databaseLayer())
                )
              ),
              Effect.provide(previewContainerConfig)
            )
          ).then(() => new Headers([["set-cookie", clearingCookie]])),
      });
      const session = Layer.succeed(WorkspaceSessionAuthority, {
        getSession: async () => ({
          user: {
            id: accountId,
            email,
            emailVerified: true,
            name: "Synthetic customer",
            createdAt: new Date(0),
            updatedAt: new Date(0),
            deletionRequestedAt: null,
          },
        }),
      });

      const answer = await Effect.runPromise(
        RpcTest.makeClient(AccountRpcs).pipe(
          Effect.flatMap((client) => client["Account.deleteAccount"]()),
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              AccountRpcHandlers,
              CallerContextLive,
              RequireCustomerLive,
              layerCallerContextClient({
                correlationId: crypto.randomUUID(),
                locale: "cs-CZ",
                clientAddress: Option.none(),
                userAgent: Option.none(),
                cookie: "__Secure-better-auth.session_token=synthetic",
              })
            ).pipe(
              Layer.provide(
                Layer.mergeAll(
                  databaseLayer(),
                  session,
                  authority,
                  ReviewAccounts.Default.pipe(Layer.provide(databaseLayer()))
                )
              )
            )
          )
        )
      );

      expect(answer.result).toEqual({
        deletion: { status: "deleted" },
        setCookies: [clearingCookie],
        personAnonymisation: { reason: "deleted-account", accountId },
      });
      expect(destroyed).toEqual([
        Schema.decodeSync(CloudinaryPublicIdSchema)(
          `avatars/preview/synthetic-commit/${accountId}`
        ),
      ]);
      const [row] = await database()
        .db.select({ deletedAt: customerAccounts.deletedAt })
        .from(customerAccounts)
        .where(eq(customerAccounts.id, accountId))
        .pipe(Effect.runPromise);
      expect(row?.deletedAt).not.toBeNull();
    });
  }
);
