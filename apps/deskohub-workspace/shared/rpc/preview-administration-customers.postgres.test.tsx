import { describe, expect, test } from "bun:test";
import * as backend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { prerender } from "react-dom/static";
import { administrationActions } from "@/db/schema";
import { accountRoleGrants } from "@/db/schema/account-role-grants";
import { m } from "@/features/administration/i18n";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import { parseCsv } from "@/shared/testing/csv.test-utils";
import { seedAdministratorHistory } from "./preview-administration-history.test-utils";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Installed administrator customer directory",
  () => {
    test("pairs customer records, reservations and discount codes even for identical customer IDs", async () => {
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
          firstDotypos,
          secondDotypos,
          firstBookingCustomerId: customerId,
          withFrontend,
        }) => {
          const { loadInstalledPage, runCheckoutAction, Navigation } =
            await import("./preview-checkout-page.test-utils");
          const pages = await import(
            "@/features/administration/page-data.server"
          );
          const { AdministrationCustomerDetailContent } = await import(
            "@/app/[locale]/admin/customers/[customerId]/page"
          );
          const { searchAdministrationCustomers } = await import(
            "@/features/administration/actions"
          );
          const {
            loadDiscountCustomerSections,
            loadDiscountAdminCustomerCodeCreationPageData,
          } = await import("@/features/discounts/admin/page-data.server");
          const { mutateDiscountAdmin } = await import(
            "@/features/discounts/admin/actions"
          );
          const check = (
            application: typeof one,
            actor: typeof firstBystander,
            buyer: typeof firstCustomer,
            sibling: typeof secondBystander
          ) =>
            withFrontend(application, ({ routes }) =>
              Effect.gen(function* () {
                const first = application === one;
                const db = (first ? firstSuite : secondSuite).database.db;
                const other = (first ? secondSuite : firstSuite).database.db;
                const provider = first ? firstDotypos : secondDotypos;
                const contact = provider.customers.get(customerId);
                const foreign = (
                  first ? secondDotypos : firstDotypos
                ).customers.get(customerId);
                if (!contact?.lastName || !foreign?.lastName)
                  throw new Error("Missing synthetic customers");
                const locale = first ? "en-US" : "cs-CZ";
                const count = first ? 1 : 2;
                const { day, reservationIds } = yield* seedAdministratorHistory(
                  { db, provider, count, author: buyer.accountId, customerId }
                );
                const website = actor.web(routes);
                const download = (
                  web: typeof website,
                  list: "customers" | "reservations"
                ) =>
                  Effect.promise(() =>
                    web.administrationExport(list, locale, day.toString())
                  );
                const exportDenied = (web: typeof website) =>
                  Effect.gen(function* () {
                    for (const list of ["customers", "reservations"] as const) {
                      const response = yield* download(web, list);
                      expect(response.status).toBe(404);
                      expect(response.headers.has("content-disposition")).toBe(
                        false
                      );
                    }
                  });
                const denied = (web: typeof website, signedOut = false) =>
                  loadInstalledPage(web, locale, async () => {
                    const failure = await pages
                      .loadAdministrationCustomer(customerId)
                      .then(
                        () => undefined,
                        (cause: unknown) => {
                          if (!(cause instanceof Navigation)) throw cause;
                          return cause;
                        }
                      );
                    expect(failure).toBeInstanceOf(Navigation);
                    if (signedOut)
                      expect(failure?.location?.includes("/auth/sign-in")).toBe(
                        true
                      );
                    else expect(failure?.location).toBeUndefined();
                  });
                const audit = (connection: typeof db) =>
                  connection
                    .select({
                      actor: administrationActions.actorAccountId,
                      operation: administrationActions.operation,
                      outcome: administrationActions.outcome,
                    })
                    .from(administrationActions)
                    .orderBy(administrationActions.operation);
                const siblingActions = yield* audit(other);
                yield* denied(website);
                yield* exportDenied(website);
                yield* db.insert(accountRoleGrants).values({
                  accountId: actor.accountId,
                  role: "administrator",
                });
                yield* denied(buyer.web(routes));
                yield* denied(routes.web(""), true);
                yield* denied(sibling.web(routes), true);
                yield* exportDenied(routes.web(""));
                yield* exportDenied(buyer.web(routes));
                yield* exportDenied(sibling.web(routes));
                const read = <A,>(load: () => Promise<A>) =>
                  loadInstalledPage(website, locale, load);
                const search = (query: string) =>
                  runCheckoutAction(
                    website,
                    locale,
                    () => searchAdministrationCustomers({ query }),
                    "/admin/customers"
                  );
                const result = yield* search(contact.lastName);
                expect(result.data?.kind).toBe("matched");
                if (result.data?.kind !== "matched")
                  throw new Error("Missing synthetic search result");
                expect(result.data.customers.map((row) => row.id)).toEqual([
                  customerId,
                ]);
                const missing = yield* search(foreign.lastName);
                expect(
                  missing.data?.kind === "matched" &&
                    missing.data.customers.length > 0
                ).toBe(false);
                const lookup = yield* read(() =>
                  pages.loadAdministrationCustomer(customerId)
                );
                expect(lookup.kind).toBe("found");
                if (lookup.kind !== "found")
                  throw new Error("Missing synthetic customer");
                expect(lookup.customer.displayName).toContain(contact.lastName);
                expect(
                  yield* read(() =>
                    pages.loadAdministrationCustomerBreadcrumbLabel(
                      customerId,
                      locale
                    )
                  )
                ).toContain(contact.lastName);
                const list = yield* read(
                  () =>
                    pages.loadAdministrationCustomersPage(
                      Promise.resolve({
                        from: day.toString(),
                        to: day.toString(),
                      })
                    ).result
                );
                expect(list.items.map((row) => row.customerId)).toEqual([
                  customerId,
                ]);
                expect(list.items[0]?.reservationCount).toBe(count);
                for (const listName of ["customers", "reservations"] as const) {
                  const downloadResult = yield* download(website, listName);
                  expect(downloadResult.status).toBe(200);
                  expect(downloadResult.headers.get("content-type")).toBe(
                    "text/csv; charset=utf-8"
                  );
                  expect(downloadResult.headers.get("cache-control")).toBe(
                    "private, no-store"
                  );
                  expect(
                    downloadResult.headers
                      .get("content-disposition")
                      ?.includes(`${listName}-`)
                  ).toBe(true);
                  const text = yield* Effect.promise(() =>
                    downloadResult.text()
                  );
                  const [header, ...records] = parseCsv(text);
                  expect(header?.length).toBeGreaterThan(0);
                  expect(text.includes(foreign.lastName)).toBe(false);
                  if (listName === "customers") {
                    expect(records).toHaveLength(1);
                    expect(records[0]?.[0]).toBe(String(customerId));
                    expect(records[0]?.[1]).toContain(contact.lastName);
                    expect(records[0]?.[4]).toBe(String(count));
                  } else {
                    expect(records.map((row) => row[0]).sort()).toEqual(
                      reservationIds
                    );
                  }
                }
                const activity = yield* read(() =>
                  pages.loadAdministrationCustomerActivity(customerId)
                );
                expect(
                  activity.reservations.map((row) => row.id).sort()
                ).toEqual(reservationIds);
                const dates = yield* read(() =>
                  pages.loadAdministrationCustomerReservationActivity(
                    customerId
                  )
                );
                expect(
                  dates.dates?.find((row) => row.date === day.toString())?.count
                ).toBe(count);
                const sections = () =>
                  read(() =>
                    loadDiscountCustomerSections(
                      customerId,
                      Promise.resolve({})
                    )
                  );
                expect((yield* sections()).sections?.codes).toEqual([]);
                const creation = yield* read(() =>
                  loadDiscountAdminCustomerCodeCreationPageData(customerId)
                );
                expect(creation.customer.id).toBe(customerId);
                const code = first ? "APRIL01" : "MARCH02";
                const create = (web: typeof website) =>
                  runCheckoutAction(
                    web,
                    locale,
                    () =>
                      mutateDiscountAdmin({
                        kind: "create-customer-code",
                        customerId,
                        code: {
                          code,
                          enabled: true,
                          validFrom: null,
                          validUntil: null,
                          maxUses: 2,
                        },
                        discount: {
                          kind: "new",
                          discount: {
                            labels: {
                              "cs-CZ": "Jarní sleva",
                              "en-US": "Spring discount",
                            },
                            adjustment: {
                              kind: "percentage",
                              basisPoints: 1000,
                            },
                            products: [{ kind: "cowork" }],
                          },
                        },
                      }),
                    "/admin/customers"
                  );
                expect((yield* create(buyer.web(routes))).data).toBeUndefined();
                expect(
                  (yield* create(sibling.web(routes))).data
                ).toBeUndefined();
                expect((yield* sections()).sections?.codes).toEqual([]);
                expect((yield* create(website)).data?.notice).toBeString();
                const updated = yield* sections();
                expect(updated.sections?.codes.map((row) => row.code)).toEqual([
                  code,
                ]);
                const rendered = yield* loadInstalledPage(
                  website,
                  locale,
                  async () => {
                    const detail = await AdministrationCustomerDetailContent({
                      params: Promise.resolve({ customerId }),
                      searchParams: Promise.resolve({}),
                    });
                    const { prelude } = await prerender(
                      <RouteLocaleProvider locale={locale}>
                        {detail}
                      </RouteLocaleProvider>,
                      { progressiveChunkSize: Number.POSITIVE_INFINITY }
                    );
                    return new Response(prelude).text();
                  },
                  // Passes and reservation links read after their access checks.
                  // Both profiles also stream their own linked invoices.
                  { parallelBatches: [4, 2], concurrentReads: first ? 3 : 1 }
                );
                expect(rendered).toContain(
                  m.accountingInvoiceLinkedEmpty({}, { locale })
                );
                expect(
                  rendered.includes(m.passActionsGrant({}, { locale }))
                ).toBe(first);
                expect(rendered.includes(code)).toBe(true);
                expect(rendered.includes(contact.lastName)).toBe(true);
                expect(rendered.includes(foreign.lastName)).toBe(false);
                const rows = yield* audit(db);
                expect(rows.some((row) => row.actor === actor.accountId)).toBe(
                  true
                );
                yield* db
                  .delete(accountRoleGrants)
                  .where(eq(accountRoleGrants.accountId, actor.accountId));
                yield* denied(website);
                yield* exportDenied(website);
                expect((yield* create(website)).data).toBeUndefined();
                expect(yield* audit(db)).toEqual(rows);
                expect(yield* audit(other)).toEqual(siblingActions);
              })
            );
          await check(one, firstBystander, firstCustomer, secondBystander);
          await check(two, secondBystander, secondCustomer, firstBystander);
        },
        {
          first: { cowork_passes: true },
          second: { cowork_passes: false },
          website: { cowork_passes: false },
        }
      );
    }, 120_000);
  }
);
