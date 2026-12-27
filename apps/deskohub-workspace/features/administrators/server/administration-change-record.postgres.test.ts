import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { administrationActions } from "@deskohub/workspace-backend/db/schema";
import { desc, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { AdministratorAccountActor } from "@/features/administrators/account-role";
import { mockAdministrationActionRequest } from "@/shared/testing/workspace-action-request.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";

const testDatabase = await createWorkspacePostgresSuiteDatabase(
  "administration_change_record"
);
afterAll(() => testDatabase?.close());

if (testDatabase) {
  mock.module("server-only", () => ({}));
  mock.module("@deskohub/workspace-backend/db/auth-database-pool", () => ({
    openAuthDatabasePool: () => ({}),
  }));
  mock.module("@deskohub/workspace-backend/db/database-provider", () => ({
    workspaceDatabaseLayer: testDatabase.layer,
  }));
  const nextCache = await import("next/cache");
  mock.module("next/cache", () => ({
    ...nextCache,
    revalidatePath: () => undefined,
    revalidateTag: () => undefined,
    updateTag: () => undefined,
  }));
}

describe.skipIf(!testDatabase)(
  "administration changes made on the website",
  () => {
    if (!testDatabase) return;
    const { db } = testDatabase;
    let administrator: AdministratorAccountActor;
    let actions: {
      readonly discounts: typeof import("@/features/discounts/admin/actions");
      readonly administrators: typeof import("../admin/actions");
    };

    /** The newest rows of the acting administrator, without their IDs. */
    const recorded = () =>
      Effect.runPromise(
        db
          .select()
          .from(administrationActions)
          .where(
            eq(administrationActions.actorAccountId, administrator.accountId)
          )
          .orderBy(desc(administrationActions.startedAt))
      );

    beforeAll(async () => {
      const { AdministrationActionLog } = await import(
        "@/features/admin-cli/administration-action-log.service"
      );
      const actionLog = AdministrationActionLog.Live;
      const { access } = await mockAdministrationActionRequest({
        referer: "https://deskohub.test/en-US/admin",
      });
      // This test reads what the real action log stores.
      AdministrationActionLog.Live = actionLog;
      administrator = await Effect.runPromise(
        workspaceFixtures(db).account("change-record-actor", {
          roles: ["administrator"],
        })
      );
      access.actAs(administrator);
      actions = {
        discounts: await import("@/features/discounts/admin/actions"),
        administrators: await import("../admin/actions"),
      };
    });

    test("creating a discount leaves a row naming the person, time, action and discount", async () => {
      const result = await actions.discounts.mutateDiscountAdmin({
        kind: "create-discount",
        discount: {
          labels: { "cs-CZ": "Syntetická sleva", "en-US": "Synthetic launch" },
          adjustment: { kind: "percentage", basisPoints: 1000 },
          products: [{ kind: "cowork" }],
        },
      });
      const createdDiscountId = result.data?.createdDiscountId;

      expect(createdDiscountId).toBeString();
      expect(await recorded()).toEqual([
        expect.objectContaining({
          operation: "administration.mutateDiscounts.create-discount",
          changedRecordId: createdDiscountId,
          outcome: "succeeded",
          failure: null,
          actorAccountId: administrator.accountId,
          actorAccountEmail: administrator.email,
          cliSessionId: null,
          assistantConnectionId: null,
          startedAt: expect.any(Temporal.Instant),
          finishedAt: expect.any(Temporal.Instant),
        }),
      ]);
    });

    test("granting the role leaves a row naming the account, not its email", async () => {
      const granted = await Effect.runPromise(
        workspaceFixtures(db).account("change-record-granted")
      );
      const grant = () =>
        actions.administrators.grantAdministrator({ email: granted.email });
      const expected = {
        operation: "administrators.grantAdministrator",
        changedRecordId: granted.accountId,
        failure: null,
      };

      expect((await grant()).data).toMatchObject({ changed: true });
      const [first] = await recorded();
      expect(first).toMatchObject({ ...expected, outcome: "succeeded" });

      expect((await grant()).data).toMatchObject({ changed: false });
      const [repeat] = await recorded();
      expect(repeat).toMatchObject({ ...expected, outcome: "replayed" });
      expect(JSON.stringify([first, repeat])).not.toContain(granted.email);
    });

    test("removing an administrator leaves a row naming the removed account", async () => {
      const removed = await Effect.runPromise(
        workspaceFixtures(db).account("change-record-removed", {
          roles: ["administrator"],
        })
      );

      const result = await actions.administrators.revokeAdministrator({
        accountId: removed.accountId,
      });

      expect(result.data).toEqual({ changed: true });
      const [row] = await recorded();
      expect(row).toMatchObject({
        operation: "administrators.revokeAdministrator",
        changedRecordId: removed.accountId,
        outcome: "succeeded",
        actorAccountEmail: administrator.email,
      });
    });

    test("a refused change is stored as failed, with its reason's tag", async () => {
      const result = await actions.administrators.revokeAdministrator({
        accountId: administrator.accountId,
      });

      expect(result.data).toBeUndefined();
      const [row] = await recorded();
      expect(row).toMatchObject({
        operation: "administrators.revokeAdministrator",
        changedRecordId: administrator.accountId,
        outcome: "failed",
        failure: "AdministratorSelfRevocationError",
      });
    });
  }
);
