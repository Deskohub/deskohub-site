import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import {
  appendCustomerProvisioningMarker,
  customerLifecycle,
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  DotyposCustomerSchema,
  DotyposService,
  DotyposUncertain,
  FindCustomerResult,
} from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { resolvePassHolderCustomer } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-purchase";
import { Deferred, Effect, Fiber, Layer, Option, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { customerAccounts } from "@/db/schema";
import { WorkspaceLocks } from "@/db/workspace-locks";
import { NoReviewAccounts } from "@/features/review-accounts/backend/review-accounts.repository.mock";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { customerAccountIdSchema } from "../customer-account";
import { CurrentCustomerAccount } from "./current-customer-account";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { CustomerAccountSections } from "./customer-account-sections";
import { CustomerAuthentication } from "./customer-authentication.service";
import { signedInAuthentication } from "./customer-authentication.test-utils";
import { CustomerDotyposAdapter } from "./customer-dotypos-adapter.service";

const suiteDatabase = await createWorkspacePostgresSuiteDatabase(
  "customer_email_lock"
);

/**
 * Dotypos holding only an expired customer, with a pause between each lookup
 * and create, so unserialized callers all look before anyone creates.
 */
const makeSlowDotypos = (email: string) => {
  const makeCustomer = (expireDate: string | null) =>
    Schema.decodeUnknownSync(DotyposCustomerSchema)({
      id: crypto.randomUUID(),
      _cloudId: "1",
      email,
      firstName: "Ada",
      points: "0",
      flags: "0",
      display: true,
      deleted: false,
      expireDate,
    });
  const customers = [makeCustomer("2020-01-01T00:00:00.000Z")];
  const isCurrent = (customer: (typeof customers)[number]) =>
    customerLifecycle(customer, new Date()) === "active";
  const find = Effect.sync(() => {
    const [customer, other] = customers.filter(isCurrent);
    return customer && other
      ? FindCustomerResult.Ambiguous({ matches: [customer, other] })
      : FindCustomerResult.Matched({
          customer: customer ?? customers[0],
          matches: [...customers],
        });
  }).pipe(Effect.tap(() => Effect.sleep("50 millis")));
  const create = Effect.sync(() => {
    const created = makeCustomer(null);
    customers.push(created);
    return created;
  });
  const patch = (
    id: string,
    change: (customer: (typeof customers)[number]) => object
  ) =>
    Effect.sync(() => {
      const index = customers.findIndex((customer) => customer.id === id);
      const customer = customers[index];
      if (!customer) return Option.none();
      customers[index] = { ...customer, ...change(customer) };
      return Option.some(customers[index]);
    });
  const reactivation = { fails: false };
  /** Requests that failed for us, which Dotypos may still apply later. */
  const lateReactivations: Effect.Effect<unknown>[] = [];
  const layer = Layer.mock(DotyposService, {
    findCustomer: () => find,
    getCustomer: (id) =>
      Effect.sync(() =>
        Option.fromNullishOr(customers.find((customer) => customer.id === id))
      ),
    createCustomer: () => create,
    findOrCreateCustomer: () =>
      find.pipe(
        Effect.flatMap((found) => {
          if (found._tag !== "Matched") {
            return Effect.die("the email has several current customers");
          }
          return isCurrent(found.customer)
            ? Effect.succeed(found.customer)
            : create;
        })
      ),
    expireCustomer: (id) => patch(id, () => ({})),
    reactivateCustomer: (id, provisioningId = "") => {
      const reactivate = patch(id, (customer) => ({
        expireDate: null,
        internalNote: appendCustomerProvisioningMarker(
          customer.internalNote,
          provisioningId
        ),
      }));
      if (!reactivation.fails) return reactivate;
      lateReactivations.push(reactivate);
      return Effect.fail(
        new DotyposUncertain({
          operation: "reactivateCustomer",
          reason: "transport",
        })
      );
    },
  });
  return { customers, lateReactivations, layer, reactivation };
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

    /** A signed-in account, with a booking someone else makes for its email. */
    const makeSignedIn = async (linkedCustomer?: DotyposCustomerId) => {
      const { accountId, email } = await Effect.runPromise(
        workspaceFixtures(suiteDatabase.db).account("email-lock", {
          linkedCustomer,
        })
      );
      const dotypos = makeSlowDotypos(email);
      const authentication = signedInAuthentication(accountId);
      const links = CustomerAccountLinkRepository.Default.pipe(
        Layer.provide(suiteDatabase.layer)
      );
      const sections = CustomerAccountSections.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            authentication,
            links,
            WorkspaceDatabaseAdvisoryLock.makeLayer(suiteDatabase.databasePool)
          )
        )
      );
      const services = Layer.mergeAll(
        sections,
        dotypos.layer,
        CurrentCustomerAccount.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              authentication,
              links,
              sections,
              NoReviewAccounts,
              CustomerDotyposAdapter.Default.pipe(Layer.provide(dotypos.layer))
            )
          )
        )
      );
      return {
        dotypos,
        email,
        services,
        signIn: Effect.flatMap(
          CurrentCustomerAccount,
          (account) => account.resolve
        ),
        book: Effect.gen(function* () {
          const accounts = yield* CustomerAccountSections;
          const provider = yield* DotyposService;
          return yield* accounts.withCustomerEmail(
            email,
            provider.findOrCreateCustomer({ firstName: "Friend", email })
          );
        }),
      };
    };

    test("a sign-up interrupted before a friend's booking leaves one current customer to book for", async () => {
      const { book, dotypos, services, signIn } = await makeSignedIn();

      await Effect.runPromise(
        Effect.gen(function* () {
          dotypos.reactivation.fails = true;
          expect(yield* signIn).toMatchObject({ kind: "unavailable" });
          const booked = yield* book;
          dotypos.reactivation.fails = false;

          expect(yield* signIn).toMatchObject({
            kind: "linked",
            account: { dotyposCustomerId: booked.id },
          });
          expect((yield* book).id).toBe(booked.id);
        }).pipe(Effect.provide(services))
      );
      expect(dotypos.customers).toHaveLength(2);
    });

    // A known limit: staff then have to merge the two current customers.
    test("a reactivation that lands after a friend's booking still links the customer's own record", async () => {
      const { book, dotypos, services, signIn } = await makeSignedIn();

      await Effect.runPromise(
        Effect.gen(function* () {
          dotypos.reactivation.fails = true;
          expect(yield* signIn).toMatchObject({ kind: "unavailable" });
          const booked = yield* book;
          yield* Effect.all(dotypos.lateReactivations);
          dotypos.reactivation.fails = false;

          const [own] = dotypos.customers;
          expect(own?.id).not.toBe(booked.id);
          expect(yield* signIn).toMatchObject({
            kind: "linked",
            account: { dotyposCustomerId: own?.id },
          });
        }).pipe(Effect.provide(services))
      );
    });

    test("a sign-in and a friend's booking at once leave one current customer to book for", async () => {
      const { book, services, signIn } = await makeSignedIn();

      await Effect.runPromise(
        Effect.gen(function* () {
          const [standing, booked] = yield* Effect.all([signIn, book], {
            concurrency: "unbounded",
          });
          expect(standing).toMatchObject({
            kind: "linked",
            account: { dotyposCustomerId: booked.id },
          });
          expect((yield* book).id).toBe(booked.id);
        }).pipe(Effect.provide(services))
      );
    });

    test("a linked account signs in while a booking holds its email", async () => {
      const customerId = DotyposCustomerIdSchema.make(crypto.randomUUID());
      const { email, services, signIn } = await makeSignedIn(customerId);

      const standing = await Effect.runPromise(
        Effect.gen(function* () {
          const accounts = yield* CustomerAccountSections;
          const held = yield* Deferred.make<void>();
          const booking = yield* Effect.forkChild(
            accounts.withCustomerEmail(
              email,
              Effect.andThen(Deferred.succeed(held, undefined), Effect.never)
            )
          );
          yield* Deferred.await(held);
          const resolved = yield* signIn.pipe(Effect.timeout("3 seconds"));
          yield* Fiber.interrupt(booking);
          return resolved;
        }).pipe(Effect.provide(services))
      );

      expect(standing).toMatchObject({
        kind: "linked",
        account: { dotyposCustomerId: customerId },
      });
    });
  }
);
