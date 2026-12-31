import { describe, expect, test } from "bun:test";
import * as backend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { createElement } from "react";
import { prerender } from "react-dom/static";
import { customerAccounts } from "@/db/schema";
import { accountRoleGrants } from "@/db/schema/account-role-grants";
import { authUser } from "@/db/schema/auth";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Administration in the installed site header",
  () => {
    test("follows the current grant and session on the site that renders both menus", async () => {
      await withInstalledCustomers(
        backend,
        async ({
          one,
          two,
          firstSuite,
          secondSuite,
          firstCustomer,
          firstBystander,
          secondCustomer,
          secondBystander,
          withFrontend,
        }) => {
          const { loadInstalledPage } = await import(
            "./preview-checkout-page.test-utils"
          );
          const { getSiteHeaderConfig } = await import(
            "@/features/site-chrome/site-header-config"
          );
          const { AdministratorEntryButton, AdministratorEntryMenuButton } =
            await import(
              "@/features/site-chrome/site-header-administrator-entry"
            );
          const { m } = await import("@/features/i18n");
          const locale = "cs-CZ";
          const link = 'href="/cs-CZ/admin"';
          const label = m.siteHeaderAdminLabel({}, { locale });
          const check = (
            app: typeof one,
            customer: typeof firstCustomer,
            other: typeof secondCustomer,
            bystander: typeof firstBystander
          ) =>
            withFrontend(app, ({ routes }) =>
              Effect.gen(function* () {
                const db = (app === one ? firstSuite : secondSuite).database.db;
                const see = (
                  web: ReturnType<typeof routes.web>,
                  expected: boolean,
                  calls: 0 | 3 = 3
                ) =>
                  loadInstalledPage(
                    web,
                    locale,
                    async () => {
                      const header = await getSiteHeaderConfig(locale);
                      await Promise.all([
                        header.account.href,
                        header.localePreference.signedIn,
                      ]);
                      const entry = header.administrator;
                      expect(await entry.visible).toBe(expected);
                      for (const component of [
                        AdministratorEntryButton,
                        AdministratorEntryMenuButton,
                      ]) {
                        const { prelude } = await prerender(
                          createElement(component, { entry })
                        );
                        const html = await new Response(prelude).text();
                        expect(html.includes(link)).toBe(expected);
                        expect(html.includes(label)).toBe(expected);
                      }
                    },
                    // Outside React’s request cache, the account link and locale picker each
                    // read sign-in state alongside the administrator check.
                    calls === 0 ? 0 : { parallelBatches: [calls] }
                  );
                const own = customer.web(routes);
                yield* see(own, false);
                yield* db.insert(accountRoleGrants).values({
                  accountId: customer.accountId,
                  role: "administrator",
                });
                yield* see(own, true);
                yield* see(other.web(routes), false);
                yield* see(routes.web(""), false, 0);
                yield* see(bystander.web(routes), false);
                yield* db
                  .insert(customerAccounts)
                  .values({ id: bystander.accountId, review: true })
                  .onConflictDoUpdate({
                    target: customerAccounts.id,
                    set: { review: true },
                  });
                yield* db.insert(accountRoleGrants).values({
                  accountId: bystander.accountId,
                  role: "administrator",
                });
                yield* see(bystander.web(routes), false);
                yield* see(own, true);
                const removed = yield* db
                  .delete(accountRoleGrants)
                  .where(eq(accountRoleGrants.accountId, customer.accountId))
                  .returning({ role: accountRoleGrants.role });
                expect(removed).toEqual([{ role: "administrator" }]);
                yield* see(own, false);
                yield* db.insert(accountRoleGrants).values({
                  accountId: customer.accountId,
                  role: "administrator",
                });
                yield* see(own, true);
                const pending = yield* db
                  .update(authUser)
                  .set({ deletionRequestedAt: new Date() })
                  .where(eq(authUser.id, customer.accountId))
                  .returning({ id: authUser.id });
                expect(pending.length).toBe(1);
                yield* see(own, false);
              })
            );
          await check(one, firstCustomer, secondCustomer, firstBystander);
          await check(two, secondCustomer, firstCustomer, secondBystander);
        },
        { website: {} }
      );
    }, 120_000);
  }
);
