import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { ConfigProvider, Context, Effect, Layer } from "effect";
import {
  CustomerAccountSections,
  HeldCustomerAccount,
} from "../features/account/backend/customer-account-sections";
import { CustomerAuthentication } from "../features/account/backend/customer-authentication.service";
import { CampaignAudienceService } from "../features/email-campaigns/backend/campaign-audience.service";
import { WorkspaceDatabase } from "./database.service";
import { WorkspaceDatabaseAdvisoryLock } from "./postgres-advisory-lock";
import { makeRecordingAdvisoryLock } from "./postgres-advisory-lock.test-utils";
import { makeRecordingWorkspaceDatabase } from "./recording-database.test-utils";

const makeHost = async () => {
  const database = await makeRecordingWorkspaceDatabase();
  const lock = makeRecordingAdvisoryLock();
  const layer = Layer.mergeAll(
    database.layer,
    lock.layer,
    ConfigProvider.layer(ConfigProvider.fromUnknown({}))
  );
  return { database, lock, layer };
};

test("nested account checks and campaign reads use the host database and lock without opening another pool", async () => {
  const accountId = customerAccountIdSchema.make("same-account-id");
  const read = async (label: string) => {
    const host = await makeHost();
    const email = testEmailAddress(label);
    host.database.setRows([[[email, null]], []]);
    const services = Layer.merge(
      CustomerAccountSections.ForProvidedAuthentication.pipe(
        Layer.provide(CustomerAuthentication.NoSession)
      ),
      CampaignAudienceService.Live
    ).pipe(Layer.provide(host.layer));
    const result = await Effect.gen(function* () {
      const accounts = yield* CustomerAccountSections;
      const audiences = yield* CampaignAudienceService;
      const held = yield* accounts.withActiveAccount(
        accountId,
        HeldCustomerAccount,
        {
          recheck: "active",
        }
      );
      return {
        email: held.email,
        audiences: yield* audiences.list({ includeArchived: false }),
      };
    }).pipe(Effect.provide(services), Effect.runPromise);
    expect(result).toEqual({ email, audiences: [] });
    expect(host.lock.entered).toEqual([["customer-account", accountId]]);
    expect(host.database.statements).toHaveLength(2);
  };
  await Promise.all([read("first-host"), read("second-host")]);
});

test("separately built hosts can share a memo map without sharing the selected database and lock", async () => {
  const hosts = await Promise.all([makeHost(), makeHost()]);
  await Effect.scoped(
    Effect.gen(function* () {
      const memoMap = yield* Layer.makeMemoMap;
      const scope = yield* Effect.scope;
      for (const host of hosts) {
        const supplied = yield* Layer.build(host.layer);
        const resolved = yield* Layer.buildWithMemoMap(
          Layer.merge(
            WorkspaceDatabase.Default,
            WorkspaceDatabaseAdvisoryLock.Default
          ),
          memoMap,
          scope
        ).pipe(Effect.provide(supplied));
        expect(Context.get(resolved, WorkspaceDatabase)).toBe(
          Context.get(supplied, WorkspaceDatabase)
        );
        expect(Context.get(resolved, WorkspaceDatabaseAdvisoryLock)).toBe(
          Context.get(supplied, WorkspaceDatabaseAdvisoryLock)
        );
      }
    })
  ).pipe(Effect.runPromise);
});
