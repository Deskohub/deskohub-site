import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import * as backend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import {
  accountRoleGrants,
  passAdministrationChanges,
  passPurchases,
} from "@/db/schema";
import { orderIdSchema } from "@/features/order";
import type { PassActionInput } from "@/features/passes/admin/pass-action-input";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Pass administration on installed previews",
  () => {
    test("opens only the issuing site's live pass controls and records its administrator's changes once", async () => {
      await withInstalledCustomers(
        backend,
        async ({
          one,
          two,
          run,
          firstSuite,
          secondSuite,
          firstCustomer,
          secondCustomer,
          firstBystander,
          secondBystander,
          firstBookingContact,
          withFrontend,
        }) => {
          const { loadInstalledPage, runCheckoutAction, Navigation } =
            await import("./preview-checkout-page.test-utils");
          const { loadAdminPasses, loadAdminPass } = await import(
            "@/features/passes/admin/pass-page-data.server"
          );
          const { submitPassAction } = await import(
            "@/features/passes/admin/pass-action"
          );
          const id = orderIdSchema.make(crypto.randomUUID());
          const grant: PassActionInput = {
            requestId: id,
            reason: "Synthetic staff grant",
            change: {
              _tag: "grant",
              email: firstBookingContact.email,
              selection: { kind: "entry-pack", tier: "open-space", size: 5 },
            },
          };
          const check = (
            application: typeof one,
            actor: typeof firstBystander,
            visitor: typeof firstCustomer,
            sibling: typeof firstBystander
          ) =>
            withFrontend(application, ({ routes }) =>
              Effect.gen(function* () {
                const first = application === one;
                const locale = first ? "en-US" : "cs-CZ";
                const website = actor.web(routes);
                const active = (first ? firstSuite : secondSuite).database.db;
                const here = <A>(load: () => Promise<A>) =>
                  loadInstalledPage(website, locale, load, 2);
                const detail = () => loadAdminPass(id);
                const change = (input: PassActionInput) =>
                  runCheckoutAction(
                    website,
                    locale,
                    () => submitPassAction(input),
                    "/admin/passes"
                  );
                const deny = (
                  web: typeof website,
                  load: () => Promise<unknown> = loadAdminPasses
                ) =>
                  loadInstalledPage(web, locale, async () => {
                    const refusal = await load().then(
                      () => undefined,
                      (cause: unknown) => {
                        if (!(cause instanceof Navigation)) throw cause;
                        return cause;
                      }
                    );
                    expect(refusal).toBeInstanceOf(Navigation);
                  });
                const history = () =>
                  active
                    .select({
                      request: passAdministrationChanges.requestId,
                      actor: passAdministrationChanges.actorAccountId,
                    })
                    .from(passAdministrationChanges);
                yield* deny(website);
                expect((yield* change(grant)).data).toBeUndefined();
                yield* active.insert(accountRoleGrants).values({
                  accountId: actor.accountId,
                  role: "administrator",
                });
                yield* deny(routes.web(""));
                yield* deny(visitor.web(routes));
                yield* deny(sibling.web(routes));
                if (!first) {
                  yield* deny(website);
                  yield* deny(website, detail);
                  expect((yield* change(grant)).data).toBeUndefined();
                  expect(
                    yield* active
                      .select({ id: passPurchases.id })
                      .from(passPurchases)
                  ).toEqual([]);
                  expect(yield* history()).toEqual([]);
                  return;
                }
                expect((yield* here(loadAdminPasses)).passes).toEqual([]);
                const completed = { passId: id, status: "completed" } as const;
                expect((yield* change(grant)).data).toEqual(completed);
                expect((yield* change(grant)).data).toEqual(completed);
                expect(
                  (yield* here(loadAdminPasses)).passes.map((pass) => pass.id)
                ).toEqual([id]);
                const issued = yield* here(detail);
                expect(issued.pass.id).toBe(id);
                expect(issued.paymentState).toBe("complimentary");
                expect(issued.actions?.adjustment?.holderAccountId).toBe(
                  firstCustomer.accountId
                );
                expect(issued.actions?.adjustment?.holderVersion).toBe(0);
                expect(issued.actions?.audit).toHaveLength(1);
                const lastDay = Temporal.PlainDate.from(
                  issued.pass.validUntil
                ).add({ days: 3 });
                const extend: PassActionInput = {
                  requestId: crypto.randomUUID(),
                  reason: "Synthetic validity correction",
                  change: {
                    _tag: "validity",
                    passId: id,
                    expectedValidUntil: issued.pass.validUntil,
                    lastDay: lastDay.toString(),
                    refundValue: 0,
                  },
                };
                expect((yield* change(extend)).data).toEqual(completed);
                expect(
                  (yield* change({ ...extend, requestId: crypto.randomUUID() }))
                    .data
                ).toBeUndefined();
                const extended = yield* here(detail);
                expect(extended.pass.validUntil).toBe(
                  plainDateStringSchema.make(
                    lastDay.add({ days: 1 }).toString()
                  )
                );
                const transfer: PassActionInput = {
                  requestId: crypto.randomUUID(),
                  reason: "Synthetic holder correction",
                  change: {
                    _tag: "reassign",
                    passId: id,
                    expectedHolderAccountId: firstCustomer.accountId,
                    expectedHolderVersion: 0,
                    email: testEmailAddress(
                      `preview-app-locale-first-bystander-${run}`
                    ),
                  },
                };
                expect((yield* change(transfer)).data).toEqual(completed);
                const reassigned = yield* here(detail);
                expect(reassigned.actions?.adjustment?.holderAccountId).toBe(
                  actor.accountId
                );
                expect(reassigned.actions?.adjustment?.holderVersion).toBe(1);
                const cancel: PassActionInput = {
                  requestId: crypto.randomUUID(),
                  reason: "Synthetic cancellation",
                  change: {
                    _tag: "cancel",
                    passId: id,
                    expectedValidUntil: extended.pass.validUntil,
                    refundValue: 0,
                    sendCancellationEmail: false,
                  },
                };
                expect((yield* change(cancel)).data).toEqual(completed);
                const cancelled = yield* here(detail);
                expect(cancelled.storedStatus).toBe("cancelled");
                expect(cancelled.actions?.audit).toHaveLength(4);
                expect(cancelled.actions?.adjustment).toBeNull();
                yield* active
                  .delete(accountRoleGrants)
                  .where(eq(accountRoleGrants.accountId, actor.accountId));
                yield* deny(website, detail);
                expect(
                  (yield* change({ ...grant, requestId: crypto.randomUUID() }))
                    .data
                ).toBeUndefined();
                expect(
                  yield* active
                    .select({
                      id: passPurchases.id,
                      status: passPurchases.status,
                    })
                    .from(passPurchases)
                ).toEqual([{ id, status: "cancelled" }]);
                const audit = yield* history();
                expect(audit).toHaveLength(4);
                for (const input of [grant, extend, transfer, cancel])
                  expect(audit).toContainEqual({
                    request: input.requestId,
                    actor: actor.accountId,
                  });
              })
            );
          await check(one, firstBystander, firstCustomer, secondBystander);
          await check(two, secondBystander, secondCustomer, firstBystander);
        },
        {
          website: { cowork_passes: false },
          first: { cowork_passes: true },
          second: { cowork_passes: false },
        }
      );
    }, 120_000);
  }
);
