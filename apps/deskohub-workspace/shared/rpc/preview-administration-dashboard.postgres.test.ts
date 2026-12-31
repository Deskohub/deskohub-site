import { describe, expect, test } from "bun:test";
import * as backend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { administrationActions, fioPaymentSettlements } from "@/db/schema";
import { accountRoleGrants } from "@/db/schema/account-role-grants";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Installed administrator dashboard",
  () => {
    test("reads the current preview's reservations only while the caller has its administrator grant", async () => {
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
          firstBookingCustomerId,
          firstDotypos,
          secondDotypos,
          withFrontend,
        }) => {
          const { loadInstalledPage, Navigation } = await import(
            "./preview-checkout-page.test-utils"
          );
          const {
            loadAdministrationOverview,
            loadAdministrationReservationActivity,
            loadAdministrationReservationOverview,
            loadAdministrationReservationAttention,
            loadAdministrationReservationsPage,
          } = await import("@/features/administration/page-data.server");
          const { loadAdministrationFioQueue } = await import(
            "@/features/administration/fio-settlement-page-data.server"
          );
          const {
            loadHeldPassChanges,
            loadHeldPassWithdrawals,
            loadUnreleasedPasses,
          } = await import("@/features/passes/admin/pass-page-data.server");
          const check = (
            application: typeof one,
            actor: typeof firstCustomer,
            other: typeof firstBystander,
            sibling: typeof secondCustomer,
            count: number
          ) =>
            withFrontend(application, ({ routes }) =>
              Effect.gen(function* () {
                const db = (application === one ? firstSuite : secondSuite)
                  .database.db;
                const locale = application === one ? "en-US" : "cs-CZ";
                const website = actor.web(routes);
                const fixtures = workspaceFixtures(db);
                const day = getCurrentWorkspaceDate().subtract({ days: 1 });
                const provider =
                  application === one ? firstDotypos : secondDotypos;
                const rows = yield* Effect.forEach(
                  Array.from({ length: count }, (_, index) => index),
                  Effect.fnUntraced(function* (index) {
                    const startsAt = day
                      .toZonedDateTime({
                        timeZone: workspaceSiteConstants.location.timeZone,
                        plainTime: "09:00",
                      })
                      .add({ hours: 2 * index });
                    const booking = yield* provider.service.createReservation({
                      customerId: firstBookingCustomerId,
                      tableId: provider.tableId,
                      startDate: new Date(startsAt.epochMilliseconds),
                      endDate: new Date(
                        startsAt.add({ hours: 1 }).epochMilliseconds
                      ),
                      status: "CONFIRMED",
                      seats: 1,
                    });
                    return yield* fixtures.reservation({
                      author: actor.accountId,
                      customer: firstBookingCustomerId,
                      stage: {
                        reservation: "confirmed",
                        payment: "paid",
                        fulfillment: "fulfilled",
                      },
                      overrides: { dotyposReservationId: booking.id },
                    });
                  })
                );
                const reservationIds = rows.map((row) => row.id).sort();
                const unmatched = () =>
                  loadAdministrationFioQueue("unmatched", undefined);
                const settlements = yield* db
                  .insert(fioPaymentSettlements)
                  .values(
                    reservationIds.map((id) => ({
                      accountKey: "synthetic-settlement",
                      movementId: id,
                      amountValue: 10000,
                      currency: "CZK",
                      bookingDate: day.toString(),
                      observedAt: Temporal.Now.instant(),
                      disposition: "discrepancy" as const,
                      discrepancyReason: "reference_absent" as const,
                    }))
                  )
                  .returning({ id: fioPaymentSettlements.id });
                const readList = async () => {
                  const { input, result } = loadAdministrationReservationsPage(
                    Promise.resolve({
                      page: "1",
                      from: day.toString(),
                      to: day.toString(),
                    })
                  );
                  const [query, page] = await Promise.all([input, result]);
                  return { query, page };
                };
                const denied = (
                  web: typeof website,
                  read: () => Promise<unknown>,
                  guest = false
                ) =>
                  loadInstalledPage(web, locale, async () => {
                    const refusal = await read().then(
                      () => undefined,
                      (cause: unknown) => {
                        if (!(cause instanceof Navigation)) throw cause;
                        return cause;
                      }
                    );
                    expect(refusal).toBeInstanceOf(Navigation);
                    if (guest)
                      expect(refusal?.location).toContain("/auth/sign-in");
                    else expect(refusal?.location).toBeUndefined();
                  });
                yield* denied(website, readList);
                yield* db.insert(accountRoleGrants).values({
                  accountId: actor.accountId,
                  role: "administrator",
                });
                const { query, page } = yield* loadInstalledPage(
                  website,
                  locale,
                  readList
                );
                expect(page.total).toBe(count);
                expect(page.page).toBe(1);
                expect(query.page).toBe(1);
                expect(page.items.map((row) => row.id).sort()).toEqual(
                  reservationIds
                );
                const counts = yield* loadInstalledPage(
                  website,
                  locale,
                  loadAdministrationReservationOverview
                );
                const overview = yield* loadInstalledPage(
                  website,
                  locale,
                  loadAdministrationOverview
                );
                expect(overview).toMatchObject(counts);
                expect(counts.lastSevenDays).toMatchObject({
                  value: count,
                  unavailable: false,
                });
                const activity = yield* loadInstalledPage(
                  website,
                  locale,
                  loadAdministrationReservationActivity
                );
                expect(activity.dates).toEqual([
                  { date: day.toString(), count },
                ]);
                const attention = yield* loadInstalledPage(
                  website,
                  locale,
                  loadAdministrationReservationAttention,
                  "two-on-one-client"
                );
                expect(attention).toEqual({ attention: 0, refunds: 0 });
                const staffQueue = yield* loadInstalledPage(
                  website,
                  locale,
                  unmatched
                );
                expect(
                  staffQueue.movements.map((row) => row.id).sort()
                ).toEqual(settlements.map((row) => row.id).sort());
                const refund = yield* loadInstalledPage(website, locale, () =>
                  loadAdministrationFioQueue("refund_required", undefined)
                );
                expect(refund.movements).toEqual([]);
                const held = yield* loadInstalledPage(
                  website,
                  locale,
                  loadHeldPassChanges
                );
                expect(held).toMatchObject({ total: 0, changes: [] });
                const withdrawals = yield* loadInstalledPage(
                  website,
                  locale,
                  loadHeldPassWithdrawals
                );
                expect(withdrawals).toMatchObject({
                  total: 0,
                  withdrawals: [],
                });
                const unreleased = yield* loadInstalledPage(
                  website,
                  locale,
                  loadUnreleasedPasses
                );
                expect(unreleased).toMatchObject({ total: 0, passes: [] });
                yield* denied(other.web(routes), loadAdministrationOverview);
                yield* denied(sibling.web(routes), readList, true);
                yield* denied(
                  routes.web(""),
                  loadAdministrationReservationActivity,
                  true
                );
                yield* db
                  .delete(accountRoleGrants)
                  .where(eq(accountRoleGrants.accountId, actor.accountId));
                yield* denied(website, readList);
                yield* denied(website, loadAdministrationReservationOverview);
                yield* denied(website, unmatched);
                yield* denied(website, loadHeldPassWithdrawals);
                yield* denied(website, loadHeldPassChanges);
                yield* denied(website, loadUnreleasedPasses);
                expect(
                  yield* db
                    .select({ id: administrationActions.id })
                    .from(administrationActions)
                ).toEqual([]);
              })
            );
          await check(one, firstCustomer, firstBystander, secondCustomer, 1);
          await check(two, secondCustomer, secondBystander, firstCustomer, 2);
        },
        { website: {} }
      );
    }, 120_000);
  }
);
