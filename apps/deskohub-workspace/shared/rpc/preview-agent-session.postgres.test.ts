import { describe, expect, test } from "bun:test";
import * as backend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { customerAccounts } from "@/db/schema";
import { accountRoleGrants } from "@/db/schema/account-role-grants";
import { authOauthClient, authUser } from "@/db/schema/auth";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Connecting an assistant on an installed preview",
  () => {
    test("reads pending deletion and the signed-in customer only on the initiating preview", async () => {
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
          withFrontend,
        }) => {
          const { loadInstalledPage } = await import(
            "./preview-checkout-page.test-utils"
          );
          const { readCustomerAgentSession } = await import(
            "@/features/account/components/customer-agent-session.server"
          );
          const { default: ConsentPage } = await import(
            "@/app/[locale]/(site)/(minimal-header)/auth/consent/page"
          );
          const clientId = "installed-assistant";
          const hostNames = ["Garden Reader", "Meadow Reader"] as const;
          const registration = (name: string) => ({
            id: "local-reader",
            clientId,
            name,
            uri: "https://agent.example",
            redirectUris: ["https://agent.example/return"],
            scopes: ["reservations:read", "administration", "offline_access"],
            grantTypes: ["authorization_code"],
            responseTypes: ["code"],
            requirePKCE: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          });
          const check = (
            app: typeof one,
            customer: typeof firstCustomer,
            sibling: typeof secondCustomer
          ) =>
            withFrontend(app, ({ routes }) =>
              Effect.gen(function* () {
                const read = (
                  web: ReturnType<typeof routes.web>,
                  operation: string,
                  calls: 0 | 1 = 1
                ) =>
                  loadInstalledPage(
                    web,
                    "cs-CZ",
                    () => readCustomerAgentSession(operation),
                    calls
                  );
                const connect = "account.agent-connect";
                const consent = "account.agent-consent";
                const own = customer.web(routes);
                expect(yield* read(own, connect)).toBe("signed-in");
                expect(yield* read(sibling.web(routes), consent)).toBe(
                  "signed-out"
                );
                expect(yield* read(routes.web(""), connect, 0)).toBe(
                  "signed-out"
                );
                expect(yield* read(own, consent)).toBe("signed-in");
                const db = (app === one ? firstSuite : secondSuite).database.db;
                const current = app === one ? hostNames[0] : hostNames[1];
                const siblingName = app === one ? hostNames[1] : hostNames[0];
                yield* db.insert(authOauthClient).values(registration(current));
                const decision = (
                  administration: boolean,
                  web = own,
                  requestedId = clientId
                ) =>
                  loadInstalledPage(
                    web,
                    "cs-CZ",
                    async () => {
                      const page = await ConsentPage({
                        searchParams: Promise.resolve({
                          client_id: requestedId,
                          redirect_uri: "https://agent.example/return",
                          scope: administration
                            ? "reservations:read administration offline_access"
                            : "reservations:read offline_access",
                          exp: String(Math.floor(Date.now() / 1000) + 600),
                          sig: "synthetic",
                        }),
                      });
                      const html = renderToStaticMarkup(page);
                      return {
                        registered: html.includes(current),
                        sibling: html.includes(siblingName),
                        administrator: html.includes(
                          "customer-agent-consent-administration"
                        ),
                      };
                    },
                    2
                  );
                const ordinary = {
                  registered: true,
                  sibling: false,
                  administrator: false,
                };
                const urlId = "https://agent.example/oauth/client.json";
                const record = () =>
                  db
                    .select({
                      clientId: authOauthClient.clientId,
                      name: authOauthClient.name,
                      updatedAt: authOauthClient.updatedAt,
                      disabled: authOauthClient.disabled,
                    })
                    .from(authOauthClient)
                    .where(eq(authOauthClient.clientId, urlId));
                const absent = { ...ordinary, registered: false };
                const show = () => decision(false, own, urlId);
                expect(yield* show()).toEqual(absent);
                expect(yield* record()).toEqual([]);
                const stale = new Date(Date.now() - 25 * 60 * 60 * 1000);
                yield* db.insert(authOauthClient).values({
                  ...registration(current),
                  id: "url-reader",
                  clientId: urlId,
                  clientDiscoveryId: "cimd",
                  createdAt: stale,
                  updatedAt: stale,
                });
                const initial = yield* record();
                expect(initial).toHaveLength(1);
                expect(yield* show()).toEqual(absent);
                expect(yield* record()).toEqual(initial);
                yield* db
                  .update(authOauthClient)
                  .set({ updatedAt: new Date() })
                  .where(eq(authOauthClient.clientId, urlId));
                const refreshed = yield* record();
                expect(yield* show()).toEqual(ordinary);
                expect(yield* record()).toEqual(refreshed);
                for (const invalid of [
                  { updatedAt: new Date(0) },
                  { updatedAt: null },
                  { updatedAt: new Date(Date.now() + 3600_000) },
                  { updatedAt: new Date(), clientDiscoveryId: null },
                  { clientDiscoveryId: "cimd", disabled: true },
                ]) {
                  yield* db
                    .update(authOauthClient)
                    .set(invalid)
                    .where(eq(authOauthClient.clientId, urlId));
                  const invalidRecord = yield* record();
                  expect(yield* show()).toEqual(absent);
                  expect(yield* record()).toEqual(invalidRecord);
                }
                if (app === one) {
                  yield* db.insert(accountRoleGrants).values({
                    accountId: customer.accountId,
                    role: "administrator",
                  });
                  expect(yield* decision(true)).toEqual({
                    ...ordinary,
                    administrator: true,
                  });
                  expect(yield* decision(false)).toEqual(ordinary);
                  const setDisabled = (disabled: boolean) =>
                    db
                      .update(authOauthClient)
                      .set({ disabled })
                      .where(eq(authOauthClient.clientId, clientId))
                      .returning({ disabled: authOauthClient.disabled });
                  expect(yield* setDisabled(true)).toEqual([
                    { disabled: true },
                  ]);
                  expect(yield* decision(true)).toEqual({
                    ...ordinary,
                    registered: false,
                  });
                  expect(yield* setDisabled(false)).toEqual([
                    { disabled: false },
                  ]);
                  expect(yield* decision(true)).toEqual({
                    ...ordinary,
                    administrator: true,
                  });
                  const reviewer = firstBystander.accountId;
                  yield* db
                    .insert(customerAccounts)
                    .values({ id: reviewer, review: true })
                    .onConflictDoUpdate({
                      target: customerAccounts.id,
                      set: { review: true },
                    });
                  yield* db.insert(accountRoleGrants).values({
                    accountId: reviewer,
                    role: "administrator",
                  });
                  expect(
                    yield* decision(true, firstBystander.web(routes))
                  ).toEqual(ordinary);
                  const removed = yield* db
                    .delete(accountRoleGrants)
                    .where(eq(accountRoleGrants.accountId, customer.accountId))
                    .returning({ role: accountRoleGrants.role });
                  expect(removed).toEqual([{ role: "administrator" }]);
                }
                expect(yield* decision(true)).toEqual(ordinary);
                if (app === one) {
                  const setAccount = (changes: {
                    deletionRequestedAt: Date | null;
                    emailVerified?: boolean;
                  }) =>
                    firstSuite.database.db
                      .update(authUser)
                      .set(changes)
                      .where(eq(authUser.id, firstCustomer.accountId))
                      .returning({ id: authUser.id });
                  expect(
                    (yield* setAccount({ deletionRequestedAt: new Date() }))
                      .length
                  ).toBe(1);
                  expect(yield* read(own, connect)).toBe("deletion-pending");
                  expect(yield* read(own, consent)).toBe("deletion-pending");
                  expect(
                    (yield* setAccount({
                      deletionRequestedAt: null,
                      emailVerified: false,
                    })).length
                  ).toBe(1);
                  expect(yield* read(own, consent)).toBe("signed-out");
                }
              })
            );
          await check(one, firstCustomer, secondCustomer);
          await check(two, secondCustomer, firstCustomer);
        }
      );
    }, 120_000);
  }
);
