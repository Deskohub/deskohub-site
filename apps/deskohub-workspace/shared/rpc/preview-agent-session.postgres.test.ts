import { describe, expect, test } from "bun:test";
import * as backend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { authUser } from "@/db/schema/auth";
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
          firstCustomer,
          secondCustomer,
          withFrontend,
        }) => {
          const { loadInstalledPage } = await import(
            "./preview-checkout-page.test-utils"
          );
          const { readCustomerAgentSession } = await import(
            "@/features/account/components/customer-agent-session.server"
          );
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
