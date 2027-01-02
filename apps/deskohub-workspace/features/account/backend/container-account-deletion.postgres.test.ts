import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import {
  type CloudinaryPublicId,
  CloudinaryPublicIdSchema,
} from "@deskohub/cloudinary";
import {
  appendCustomerProvisioningMarker,
  DotyposCustomerSchema,
  DotyposRejected,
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
import {
  syntheticDotyposCustomerId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { CustomerAccountSections } from "./customer-account-sections";
import { CustomerAuthentication } from "./customer-authentication.service";
import { CustomerDotyposAdapter } from "./customer-dotypos-adapter.service";
import { CustomerProfileService } from "./customer-profile.service";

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
    test("a rejected pre-dispatch authentication response releases the create intent", async () => {
      const accountId = customerAccountIdSchema.make(crypto.randomUUID());
      const { db } = database();
      await Effect.runPromise(
        workspaceFixtures(db).account("unsent-create", {
          id: accountId,
          email: testEmailAddress(`unsent-${accountId}`),
          verified: true,
        })
      );
      let attempts = 0;
      const providers = stubProviders([], {
        findCustomer: () =>
          Effect.succeed(FindCustomerResult.NotFound({ matches: [] })),
        createCustomer: () => {
          attempts++;
          return Effect.fail(
            new DotyposRejected({
              operation: "createCustomer",
              reason: "invalid-response",
            })
          );
        },
      });
      const creation = CustomerProfileService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            CustomerAccountSections.Default,
            CustomerDotyposAdapter.Default,
            ReviewAccounts.Default
          )
        ),
        Layer.provide(CustomerAccountLinkRepository.Default),
        Layer.provide(CustomerAuthentication.NoSession),
        Layer.provide(providers),
        Layer.provide(databaseLayer())
      );
      const create = Effect.flatMap(CustomerProfileService, (service) =>
        service.create(accountId, { firstName: "Ada" })
      ).pipe(Effect.provide(creation), Effect.result);
      expect((await Effect.runPromise(create))._tag).toBe("Failure");
      expect((await Effect.runPromise(create))._tag).toBe("Failure");
      expect(attempts).toBe(2);
      await Effect.runPromise(
        Effect.flatMap(CustomerAccountDeletionService, (service) =>
          service.requestDeletion(accountId)
        ).pipe(
          Effect.provide(
            makeContainerAccountDeletion(() => providers).pipe(
              Layer.provide(databaseLayer())
            )
          ),
          Effect.provide(previewContainerConfig)
        )
      );
    });

    test.each(["stale", "late"] as const)(
      "a %s reactivation cannot outlive the account",
      async (mode) => {
        const accountId = customerAccountIdSchema.make(crypto.randomUUID());
        const { db } = database();
        const email = testEmailAddress(`reactivation-${accountId}`);
        await Effect.runPromise(
          workspaceFixtures(db).account("pending-reactivation", {
            id: accountId,
            email,
            verified: true,
          })
        );
        const id = crypto.randomUUID();
        const previous = DotyposCustomerSchema.make({
          id: syntheticDotyposCustomerId("pending-reactivation"),
          _cloudId: "cloud",
          email,
          firstName: "Ada",
          points: "0",
          flags: "0",
          deleted: false,
          display: true,
          expireDate: "2020-01-01T00:00:00Z",
        });
        await Effect.runPromise(
          db
            .update(customerAccounts)
            .set({ provisioningId: id, pendingDotyposCustomerId: previous.id })
            .where(eq(customerAccounts.id, accountId))
        );
        let current = previous;
        const finishActivation = () => {
          if (current === previous)
            current = {
              ...previous,
              expireDate: null,
              internalNote: appendCustomerProvisioningMarker("", id),
            };
        };
        if (mode === "stale") finishActivation();
        const providers = stubProviders([], {
          getCustomer: () => Effect.succeed(Option.some(previous)),
          expireCustomer: (_, policy) => {
            expect(policy).toBe("confirm-expired");
            // Only an unchanged expired version can win the conditional write.
            if (current === previous) current = { ...previous };
            return Effect.succeed(Option.some(current));
          },
        });
        const outcome = await Effect.runPromise(
          Effect.flatMap(CustomerAccountDeletionService, (service) =>
            service.requestDeletion(accountId)
          ).pipe(
            Effect.provide(
              makeContainerAccountDeletion(() => providers).pipe(
                Layer.provide(databaseLayer())
              )
            ),
            Effect.provide(previewContainerConfig),
            Effect.result
          )
        );
        if (mode === "late") finishActivation();
        const [after] = await Effect.runPromise(
          db
            .select()
            .from(customerAccounts)
            .where(eq(customerAccounts.id, accountId))
        );
        if (mode === "stale") {
          expect(outcome._tag).toBe("Failure");
          expect(after.deletedAt).toBeNull();
          expect(after.provisioningId).toBe(id);
        } else {
          expect(outcome._tag).toBe("Success");
          expect(after.deletedAt).not.toBeNull();
          expect(current.expireDate).toBe(previous.expireDate);
        }
      }
    );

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
                makeContainerAccountDeletion(() => providers).pipe(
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
                makeContainerAccountDeletion(() =>
                  stubProviders(destroyed)
                ).pipe(Layer.provide(databaseLayer()))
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
