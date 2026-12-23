import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import {
  customerLifecycle,
  type DotyposCustomer,
  DotyposCustomerSchema,
  DotyposService,
  FindCustomerResult,
} from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { resolvePassHolderCustomer } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-purchase";
import { Effect, Layer, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { customerAccounts } from "@/db/schema";
import { WorkspaceLocks } from "@/db/workspace-locks";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { customerAccountIdSchema } from "../customer-account";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { CustomerAccountSections } from "./customer-account-sections";
import { CustomerAuthentication } from "./customer-authentication.service";

const suiteDatabase = await createWorkspacePostgresSuiteDatabase(
  "customer_email_lock"
);

/**
 * Dotypos holding only an expired customer, with a pause between each lookup
 * and create, so unserialized callers all look before anyone creates.
 */
const makeSlowDotypos = (email: string) => {
  const makeCustomer = (id: string, expireDate: string | null) =>
    Schema.decodeUnknownSync(DotyposCustomerSchema)({
      id,
      _cloudId: "1",
      email,
      firstName: "Ada",
      points: "0",
      flags: "0",
      display: true,
      deleted: false,
      expireDate,
    });
  const customers = [makeCustomer("70001", "2020-01-01T00:00:00.000Z")];
  const find = Effect.sync(() => {
    const current = customers.filter(
      (customer) => customerLifecycle(customer, new Date()) === "active"
    );
    return { current: current[0], first: customers[0] };
  }).pipe(Effect.tap(() => Effect.sleep("50 millis")));
  const create = Effect.sync(() => {
    const created = makeCustomer(`${70_001 + customers.length}`, null);
    customers.push(created);
    return created;
  });
  const layer = Layer.mock(DotyposService, {
    findCustomer: () =>
      find.pipe(
        Effect.map(({ current, first }) => {
          const customer: DotyposCustomer | undefined = current ?? first;
          return customer
            ? FindCustomerResult.Matched({ customer, matches: customers })
            : FindCustomerResult.NotFound({ matches: [] });
        })
      ),
    createCustomer: () => create,
    findOrCreateCustomer: () =>
      find.pipe(
        Effect.flatMap(({ current }) =>
          current ? Effect.succeed(current) : create
        )
      ),
  });
  return { customers, layer };
};

describe.skipIf(!suiteDatabase)(
  "the customer email lock on disposable Postgres",
  () => {
    if (!suiteDatabase) return;
    afterAll(() => suiteDatabase.close());

    test("bookings, a gift and an invoice at once share one new customer for an expired one", async () => {
      const email = testEmailAddress(`email-lock-${crypto.randomUUID()}`);
      const dotypos = makeSlowDotypos(email);
      const holderAccountId = customerAccountIdSchema.make(crypto.randomUUID());
      const advisoryLock = WorkspaceDatabaseAdvisoryLock.makeLayer(
        suiteDatabase.databasePool
      );
      const sections = CustomerAccountSections.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(CustomerAuthentication, {
              currentUser: Effect.succeed(null),
            }),
            CustomerAccountLinkRepository.Default.pipe(
              Layer.provide(suiteDatabase.layer)
            ),
            advisoryLock
          )
        )
      );

      const ids = await Effect.runPromise(
        Effect.gen(function* () {
          const { db, transaction } = yield* WorkspaceDatabase;
          const accounts = yield* CustomerAccountSections;
          const provider = yield* DotyposService;
          yield* db.insert(customerAccounts).values({ id: holderAccountId });

          const findOrCreate = Effect.map(
            provider.findOrCreateCustomer({ firstName: "Ada", email }),
            ({ id }) => id
          );
          return yield* Effect.all(
            [
              accounts.withCustomerEmail(email, findOrCreate),
              accounts.withCustomerEmail(
                ` ${email.toUpperCase()}`,
                findOrCreate
              ),
              resolvePassHolderCustomer({
                accountId: holderAccountId,
                email,
                recipientName: "Ada Lovelace",
              }),
              transaction(
                Effect.andThen(
                  WorkspaceLocks.customerEmail(email),
                  findOrCreate
                )
              ),
            ],
            { concurrency: "unbounded" }
          );
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              suiteDatabase.layer,
              advisoryLock,
              sections,
              dotypos.layer
            )
          )
        )
      );

      expect(new Set(ids).size).toBe(1);
      expect(dotypos.customers).toHaveLength(2);
    });
  }
);
