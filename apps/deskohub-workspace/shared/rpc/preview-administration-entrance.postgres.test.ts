import { describe, expect, test } from "bun:test";
import { AdministrationStandaloneAccessCodeAttemptId } from "@deskohub/workspace-admin-api";
import * as backend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { accountRoleGrants } from "@/db/schema/account-role-grants";
import { standaloneAccessCodeAttemptEvents as attempts } from "@/db/schema/standalone-access-code-attempt-events";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Installed administrator entry access",
  () => {
    test("each simulated lock handles the same request independently and never repeats a disclosure", async () => {
      await withInstalledCustomers(
        backend,
        async ({
          one,
          two,
          firstSuite,
          secondSuite,
          firstBystander,
          secondBystander,
          firstCustomer,
          secondCustomer,
          withFrontend,
        }) => {
          const { loadInstalledPage, runCheckoutAction, Navigation } =
            await import("./preview-checkout-page.test-utils");
          const { AuthorizedAccessCodeCard } = await import(
            "@/features/access-codes/admin/access-codes-administration-screen"
          );
          const { createStandaloneAccessCode } = await import(
            "@/features/access-codes/admin/actions"
          );
          const day = getCurrentWorkspaceDate().add({ days: 1 }).toString();
          const request = {
            attemptId: AdministrationStandaloneAccessCodeAttemptId.make(
              "01980000-0000-7000-8000-000000000276"
            ),
            name: "Synthetic room",
            startsAt: `${day}T10:00`,
            endsAt: `${day}T12:00`,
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
                const other = (first ? secondSuite : firstSuite).database.db;
                const history = (db: typeof active) =>
                  db
                    .select({
                      kind: attempts.eventKind,
                      actor: attempts.actorAccountId,
                    })
                    .from(attempts)
                    .where(eq(attempts.attemptId, request.attemptId))
                    .orderBy(attempts.eventKind);
                const initial = yield* history(other);
                const submit = (web: typeof website, calls: 1 | 2 = 2) =>
                  runCheckoutAction(
                    web,
                    locale,
                    () => createStandaloneAccessCode(request),
                    "/admin/access-codes",
                    calls
                  );
                const refuse = (web: typeof website, calls: 1 | 2 = 2) =>
                  Effect.gen(function* () {
                    const denied = yield* loadInstalledPage(
                      web,
                      locale,
                      async () =>
                        AuthorizedAccessCodeCard().then(
                          () => false,
                          (cause: unknown) => {
                            if (!(cause instanceof Navigation)) throw cause;
                            return true;
                          }
                        )
                    );
                    expect(denied).toBe(true);
                    expect((yield* submit(web, calls)).data === undefined).toBe(
                      true
                    );
                  });
                yield* refuse(website);
                yield* active.insert(accountRoleGrants).values({
                  accountId: actor.accountId,
                  role: "administrator",
                });
                // With no session, the action stops after its session check.
                yield* refuse(routes.web(""), 1);
                yield* refuse(visitor.web(routes));
                yield* refuse(sibling.web(routes));
                expect(yield* history(active)).toEqual([]);
                const form = yield* loadInstalledPage(
                  website,
                  locale,
                  AuthorizedAccessCodeCard
                );
                expect(Boolean(form)).toBe(true);
                const created = (yield* submit(website)).data;
                expect(created?.status).toBe("succeeded");
                expect(created?.outcome.outcome).toBe("created");
                expect(Boolean(created && "pin" in created.outcome)).toBe(true);
                const repeated = (yield* submit(website)).data;
                expect(repeated?.outcome.outcome).toBe("already-created");
                expect(Boolean(repeated && "pin" in repeated.outcome)).toBe(
                  false
                );
                const events = [
                  { kind: "created" as const, actor: actor.accountId },
                  { kind: "started" as const, actor: actor.accountId },
                ];
                expect(yield* history(active)).toEqual(events);
                yield* active
                  .delete(accountRoleGrants)
                  .where(eq(accountRoleGrants.accountId, actor.accountId));
                yield* refuse(website);
                expect(yield* history(active)).toEqual(events);
                expect(yield* history(other)).toEqual(initial);
              })
            );
          await check(one, firstBystander, firstCustomer, secondBystander);
          await check(two, secondBystander, secondCustomer, firstBystander);
        },
        { website: {} }
      );
    }, 120_000);
  }
);
