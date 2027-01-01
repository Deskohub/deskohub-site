import { describe, expect, test } from "bun:test";
import { locales } from "@deskohub/i18n/paraglide/runtime";
import { testEmailAddress } from "@deskohub/test-email";
import * as backend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { administrationActions } from "@/db/schema";
import { accountRoleGrants } from "@/db/schema/account-role-grants";
import { authUser } from "@/db/schema/auth";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Installed website administrator roster",
  () => {
    test("uses each current account and its own API for listing, granting, auditing and revoking", async () => {
      await withInstalledCustomers(
        backend,
        async ({
          one,
          two,
          firstSuite,
          secondSuite,
          firstCustomer,
          secondCustomer,
          firstBystander,
          secondBystander,
          withFrontend,
          revalidatedPaths,
        }) => {
          const { loadInstalledPage, runCheckoutAction, Navigation } =
            await import("./preview-checkout-page.test-utils");
          const { loadAdministrators } = await import(
            "@/features/administrators/admin/page-data.server"
          );
          const { grantAdministrator, revokeAdministrator } = await import(
            "@/features/administrators/admin/actions"
          );
          const { m } = await import("@/features/administration/i18n");
          const path = "/admin/administrators";
          const refreshed = () => revalidatedPaths.map(([href]) => href);
          const affectedPaths = locales.map((lang) => `/${lang}${path}`);
          const check = (
            application: typeof one,
            acting: typeof firstCustomer,
            target: typeof firstBystander,
            sibling: typeof secondCustomer
          ) =>
            withFrontend(application, ({ routes }) =>
              Effect.gen(function* () {
                const db = (application === one ? firstSuite : secondSuite)
                  .database.db;
                const other = (application === one ? secondSuite : firstSuite)
                  .database.db;
                const locale = application === one ? "en-US" : "cs-CZ";
                const website = acting.web(routes);
                const guest = routes.web("");
                const bystander = target.web(routes);
                const actions = (host: typeof db) =>
                  host
                    .select({
                      actor: administrationActions.actorAccountId,
                      operation: administrationActions.operation,
                      outcome: administrationActions.outcome,
                      changedRecordId: administrationActions.changedRecordId,
                      cli: administrationActions.cliSessionId,
                      assistant: administrationActions.assistantConnectionId,
                    })
                    .from(administrationActions)
                    .orderBy(
                      administrationActions.startedAt,
                      administrationActions.id
                    );
                const grants = (host: typeof db) =>
                  host
                    .select({
                      accountId: accountRoleGrants.accountId,
                      grantedBy: accountRoleGrants.grantedByAccountId,
                    })
                    .from(accountRoleGrants)
                    .where(eq(accountRoleGrants.role, "administrator"))
                    .orderBy(accountRoleGrants.accountId);
                const siblingActions = yield* actions(other);
                const siblingGrants = yield* grants(other);
                const initialPaths = refreshed();
                const [user] = yield* db
                  .select({ email: authUser.email })
                  .from(authUser)
                  .where(eq(authUser.id, target.accountId));
                if (!user) throw new Error("Missing synthetic grantee");
                const list = (web: typeof website) =>
                  loadInstalledPage(web, locale, loadAdministrators);
                const denied = (web: typeof website, signedOut = false) =>
                  loadInstalledPage(web, locale, async () => {
                    const result = await loadAdministrators().then(
                      () => undefined,
                      (cause: unknown) => {
                        if (!(cause instanceof Navigation)) throw cause;
                        return cause;
                      }
                    );
                    expect(result).toBeInstanceOf(Navigation);
                    if (signedOut)
                      expect(result?.location).toContain("/auth/sign-in");
                    else expect(result?.location).toBeUndefined();
                  });
                const grant = (web: typeof website, email = user.email) =>
                  runCheckoutAction(
                    web,
                    locale,
                    () => grantAdministrator({ email }),
                    path
                  );
                const revoke = (
                  web: typeof website,
                  accountId: typeof acting.accountId
                ) =>
                  runCheckoutAction(
                    web,
                    locale,
                    () => revokeAdministrator({ accountId }),
                    path
                  );
                yield* denied(website);
                yield* db.insert(accountRoleGrants).values({
                  accountId: acting.accountId,
                  role: "administrator",
                });
                const before = yield* list(website);
                expect(before.actorAccountId).toBe(acting.accountId);
                expect(
                  before.administrators.map((row) => row.accountId)
                ).toEqual([acting.accountId]);
                yield* denied(bystander);
                yield* denied(guest, true);
                yield* denied(sibling.web(routes), true);
                const unauthorized = yield* grant(bystander);
                expect(unauthorized).toHaveProperty("serverError");
                expect(unauthorized.data).toBeUndefined();
                const crossed = yield* grant(sibling.web(routes));
                expect(crossed.data).toBeUndefined();
                expect(crossed.serverError).toBe(
                  m.administratorsGrantFailed({}, { locale })
                );
                expect(yield* actions(db)).toEqual([]);
                expect(refreshed()).toEqual(initialPaths);
                const unknown = yield* grant(
                  website,
                  testEmailAddress("not-enrolled")
                );
                expect(unknown.data).toBeUndefined();
                expect(unknown.serverError).toBe(
                  m.administratorsGrantAccountNotFound({}, { locale })
                );
                expect(refreshed()).toEqual(initialPaths);
                const added = yield* grant(website);
                expect(added).toEqual({
                  data: { changed: true, email: user.email },
                });
                expect(refreshed()).toEqual([
                  ...initialPaths,
                  ...affectedPaths,
                ]);
                expect(yield* grants(db)).toContainEqual({
                  accountId: target.accountId,
                  grantedBy: acting.accountId,
                });
                const newlyGranted = yield* list(bystander);
                expect(newlyGranted.actorAccountId).toBe(target.accountId);
                expect(
                  newlyGranted.administrators.map((row) => row.accountId).sort()
                ).toEqual([acting.accountId, target.accountId].sort());
                const unchanged = yield* list(website);
                expect(unchanged.actorAccountId).toBe(acting.accountId);
                const self = yield* revoke(website, acting.accountId);
                expect(self.serverError).toBe(
                  m.administratorsRevokeSelf({}, { locale })
                );
                expect(self.data).toBeUndefined();
                expect(refreshed()).toEqual([
                  ...initialPaths,
                  ...affectedPaths,
                ]);
                expect(yield* revoke(website, target.accountId)).toEqual({
                  data: { changed: true },
                });
                expect(yield* grants(db)).toEqual([
                  { accountId: acting.accountId, grantedBy: null },
                ]);
                yield* denied(bystander);
                const lostAccess = yield* revoke(bystander, acting.accountId);
                expect(lostAccess.data).toBeUndefined();
                expect(lostAccess).toHaveProperty("serverError");
                expect(yield* list(website)).toEqual(before);
                const events = yield* actions(db);
                expect(events.map((row) => row.outcome)).toEqual([
                  "failed",
                  "succeeded",
                  "failed",
                  "succeeded",
                ]);
                expect(events.map((row) => row.operation)).toEqual([
                  "administrators.grantAdministrator",
                  "administrators.grantAdministrator",
                  "administrators.revokeAdministrator",
                  "administrators.revokeAdministrator",
                ]);
                expect(events[2]?.changedRecordId).toBe(acting.accountId);
                expect(events[3]?.changedRecordId).toBe(target.accountId);
                for (const event of events) {
                  expect(event.actor).toBe(acting.accountId);
                  expect(event.cli).toBeNull();
                  expect(event.assistant).toBeNull();
                }
                expect(refreshed()).toEqual([
                  ...initialPaths,
                  ...affectedPaths,
                  ...affectedPaths,
                ]);
                expect(yield* actions(other)).toEqual(siblingActions);
                expect(yield* grants(other)).toEqual(siblingGrants);
              })
            );
          await check(one, firstCustomer, firstBystander, secondCustomer);
          await check(two, secondCustomer, secondBystander, firstCustomer);
        },
        { website: {} }
      );
    }, 120_000);
  }
);
