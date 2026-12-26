import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { tombstoneOrphanedAccounts } from "@deskohub/workspace-backend/features/account/backend/customer-account.repository";
import { sql } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { rejectCustomerEventInserts } from "@/shared/backend/customer-events/customer-event-outbox.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  type CustomerAccountId,
  customerAccountIdSchema,
} from "../customer-account";
import { CustomerAccountRepository } from "./customer-account.repository";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";

const testDatabase = await connectWorkspacePostgresTestDatabase();
const database = () => requireTestDatabase(testDatabase);

const makeRepositoryLayer = () =>
  CustomerAccountLinkRepository.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(WorkspaceDatabase, WorkspaceDatabase.make(database().db)),
        WorkspaceDatabaseAdvisoryLock.makeLayer(database().databasePool)
      )
    )
  );

const insertAuthUser = (id: CustomerAccountId, email: string) =>
  Effect.runPromise(
    workspaceFixtures(database().db).account("account-link", {
      id,
      email,
      verified: false,
    })
  );

const uniqueId = () => crypto.randomUUID();

describe.skipIf(!testDatabase)(
  "CustomerAccountLinkRepository on disposable Postgres",
  () => {
    test("claims idempotently for the same account and rejects a second account", async () => {
      const layer = makeRepositoryLayer();
      const firstAccount = customerAccountIdSchema.make(uniqueId());
      const secondAccount = customerAccountIdSchema.make(uniqueId());
      const dotyposCustomerId = uniqueDotyposId();

      await insertAuthUser(firstAccount, testEmailAddress(`a-${firstAccount}`));
      await insertAuthUser(
        secondAccount,
        testEmailAddress(`b-${secondAccount}`)
      );

      const outcomes = await Effect.runPromise(
        Effect.gen(function* () {
          const links = yield* CustomerAccountLinkRepository;
          const firstClaim = yield* links.claim(
            firstAccount,
            dotyposCustomerId
          );
          const secondClaim = yield* links.claim(
            firstAccount,
            uniqueDotyposId()
          );
          const rivalClaim = yield* Effect.result(
            links.claim(secondAccount, dotyposCustomerId)
          );
          return { firstClaim, secondClaim, rivalClaim };
        }).pipe(Effect.provide(layer))
      );

      expect(outcomes.firstClaim).toEqual({
        kind: "linked",
        customerId: dotyposCustomerId,
        created: true,
      });
      expect(outcomes.secondClaim).toEqual({
        kind: "linked",
        customerId: dotyposCustomerId,
        created: false,
      });
      expect(outcomes.rivalClaim._tag).toBe("Success");
      if (outcomes.rivalClaim._tag === "Success") {
        expect(outcomes.rivalClaim.success.kind).toBe("claimed");
      }
      expect(await accountDotyposCustomerId(firstAccount)).toBe(
        dotyposCustomerId
      );
    });

    test("converges concurrent claims of one account on its link", async () => {
      const layer = makeRepositoryLayer();
      const account = customerAccountIdSchema.make(uniqueId());
      const dotyposCustomerId = uniqueDotyposId();
      await insertAuthUser(account, testEmailAddress(`c-${account}`));

      const claims = await Effect.runPromise(
        Effect.gen(function* () {
          const links = yield* CustomerAccountLinkRepository;
          const [first, second] = yield* Effect.all([
            links.claim(account, dotyposCustomerId),
            links.claim(account, dotyposCustomerId),
          ]);
          return [first, second];
        }).pipe(Effect.provide(layer))
      );

      for (const claim of claims) {
        expect(claim.kind).toBe("linked");
        if (claim.kind === "linked") {
          expect(claim.customerId).toBe(dotyposCustomerId);
        }
      }

      expect(
        claims.filter((claim) => claim.kind === "linked" && claim.created)
      ).toHaveLength(1);
      expect(await accountDotyposCustomerId(account)).toBe(dotyposCustomerId);
      expect(await accountCreatedEvents(account)).toHaveLength(1);
    });

    test("reserves, binds, and promotes only the matching provisioning intent", async () => {
      const layer = makeRepositoryLayer();
      const account = customerAccountIdSchema.make(uniqueId());
      const rival = customerAccountIdSchema.make(uniqueId());
      const customerId = uniqueDotyposId();
      const intentId = uniqueId();
      await insertAuthUser(account, testEmailAddress(`provision-${account}`));
      await insertAuthUser(rival, testEmailAddress(`provision-${rival}`));

      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const links = yield* CustomerAccountLinkRepository;
          const started = yield* links.reserve(account, {
            id: intentId,
            customerId: null,
          });
          const unresolved = yield* links.pending(account);
          const hasIntent = yield* links.hasPendingProvisioning([intentId]);
          const bypass = yield* links.claim(account, customerId);
          const bound = yield* links.reserve(account, {
            id: intentId,
            customerId,
          });
          const foundWhilePending = yield* links.find(account);
          const rivalClaim = yield* links.claim(rival, customerId);
          const repeated = yield* links.reserve(account, {
            id: intentId,
            customerId,
          });
          const differentCustomer = yield* links.reserve(account, {
            id: intentId,
            customerId: uniqueDotyposId(),
          });
          const rivalReservation = yield* links.reserve(rival, {
            id: uniqueId(),
            customerId,
          });
          const wrongIntent = yield* links.claim(
            account,
            customerId,
            undefined,
            uniqueId()
          );
          const promoted = yield* links.claim(
            account,
            customerId,
            undefined,
            intentId
          );
          const rivalAfterLive = yield* links.reserve(rival, {
            id: uniqueId(),
            customerId,
          });
          return {
            started,
            unresolved,
            foundWhilePending,
            rivalClaim,
            hasIntent,
            bypass,
            bound,
            repeated,
            differentCustomer,
            rivalReservation,
            wrongIntent,
            promoted,
            rivalAfterLive,
            pendingAfterPromotion: yield* links.pending(account),
            hasIntentAfterPromotion: yield* links.hasPendingProvisioning([
              intentId,
            ]),
          };
        }).pipe(Effect.provide(layer))
      );

      expect(outcome).toEqual({
        started: true,
        unresolved: { id: intentId, customerId: null },
        foundWhilePending: null,
        rivalClaim: { kind: "claimed" },
        hasIntent: true,
        bypass: { kind: "claimed" },
        bound: true,
        repeated: true,
        differentCustomer: false,
        rivalReservation: false,
        wrongIntent: { kind: "claimed" },
        promoted: { kind: "linked", customerId, created: true },
        rivalAfterLive: false,
        pendingAfterPromotion: null,
        hasIntentAfterPromotion: false,
      });
      expect(await accountDotyposCustomerId(account)).toBe(customerId);
      expect(await accountDotyposCustomerId(rival)).toBeNull();
    });

    test("cancels only the exact intent: its id and its customer, or none yet", async () => {
      const account = customerAccountIdSchema.make(uniqueId());
      const intentId = uniqueId();
      const customerId = uniqueDotyposId();
      await insertAuthUser(account, testEmailAddress(`cancel-${account}`));

      const states = await Effect.runPromise(
        Effect.gen(function* () {
          const links = yield* CustomerAccountLinkRepository;
          yield* links.reserve(account, { id: intentId, customerId: null });
          yield* links.cancelProvisioning(account, {
            id: uniqueId(),
            customerId: null,
          });
          const afterWrongIntent = yield* links.pending(account);
          yield* links.reserve(account, { id: intentId, customerId });
          yield* links.cancelProvisioning(account, {
            id: intentId,
            customerId: null,
          });
          const afterKnownCustomer = yield* links.pending(account);
          yield* links.cancelProvisioning(account, {
            id: intentId,
            customerId,
          });
          const afterExactIntent = yield* links.pending(account);
          return { afterWrongIntent, afterKnownCustomer, afterExactIntent };
        }).pipe(Effect.provide(makeRepositoryLayer()))
      );

      expect(states).toEqual({
        afterWrongIntent: { id: intentId, customerId: null },
        afterKnownCustomer: { id: intentId, customerId },
        afterExactIntent: null,
      });
    });

    test("tombstoning clears unresolved provisioning state", async () => {
      const account = customerAccountIdSchema.make(uniqueId());
      await insertAuthUser(account, testEmailAddress(`tombstone-${account}`));

      const pending = await Effect.runPromise(
        Effect.gen(function* () {
          const links = yield* CustomerAccountLinkRepository;
          const accounts = yield* CustomerAccountRepository;
          yield* links.reserve(account, { id: uniqueId(), customerId: null });
          const before = yield* links.pending(account);
          yield* accounts.tombstone(account, Temporal.Now.instant());
          return { before, after: yield* links.pending(account) };
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              makeRepositoryLayer(),
              CustomerAccountRepository.Default.pipe(
                Layer.provide(database().layer)
              )
            )
          )
        )
      );

      expect(pending.before?.customerId).toBeNull();
      expect(pending.after).toBeNull();
      const { rows } = await database().pool.query<{
        provisioning_id: string | null;
        pending_dotypos_customer_id: string | null;
      }>(
        `select provisioning_id, pending_dotypos_customer_id
          from customer_accounts where id = $1`,
        [account]
      );
      expect(rows[0]).toEqual({
        provisioning_id: null,
        pending_dotypos_customer_id: null,
      });
    });

    test("exposes the activity state and stops it once the auth account row is gone", async () => {
      const layer = makeRepositoryLayer();
      const account = customerAccountIdSchema.make(uniqueId());
      const email = testEmailAddress(`d-${account}`);
      await insertAuthUser(account, email);
      await accountColumn(account, uniqueDotyposId());

      const marker = new Date("2026-09-02T10:00:00.000Z");
      const states = await Effect.runPromise(
        Effect.gen(function* () {
          const links = yield* CustomerAccountLinkRepository;
          const initial = yield* links.findActivityState(account);
          yield* links.markDeletionRequested(account, marker);
          const marked = yield* links.findActivityState(account);
          return { initial, marked };
        }).pipe(Effect.provide(layer))
      );

      expect(states.initial).toEqual({
        kind: "active",
        email,
        deletionRequestedAt: null,
      });
      expect(states.marked.kind).toBe("active");
      if (states.marked.kind === "active") {
        expect(states.marked.deletionRequestedAt?.toISOString()).toBe(
          marker.toISOString()
        );
      }

      await database().pool.query(`delete from auth."user" where id = $1`, [
        account,
      ]);

      const afterDeletion = await Effect.runPromise(
        Effect.gen(function* () {
          const links = yield* CustomerAccountLinkRepository;
          return yield* links.findActivityState(account);
        }).pipe(Effect.provide(layer))
      );
      expect(afterDeletion).toEqual({ kind: "missing" });
    });

    test("records account creation only for the claim that inserts the link and keeps it past deletion", async () => {
      const account = customerAccountIdSchema.make(uniqueId());
      const dotyposCustomerId = uniqueDotyposId();
      await insertAuthUser(account, testEmailAddress(`e-${account}`));

      await Effect.runPromise(
        Effect.gen(function* () {
          const links = yield* CustomerAccountLinkRepository;
          yield* links.claim(account, dotyposCustomerId);
          yield* links.claim(account, dotyposCustomerId);
        }).pipe(Effect.provide(makeRepositoryLayer()))
      );

      const recorded = await accountCreatedEvents(account);
      expect(recorded).toEqual([
        {
          dotypos_customer_id: dotyposCustomerId,
          occurred_at: await accountCreatedAt(account),
        },
      ]);

      await Effect.runPromise(
        Effect.gen(function* () {
          const accounts = yield* CustomerAccountRepository;
          yield* accounts.tombstone(account, Temporal.Now.instant());
        }).pipe(
          Effect.provide(
            CustomerAccountRepository.Default.pipe(
              Layer.provide(
                Layer.succeed(
                  WorkspaceDatabase,
                  WorkspaceDatabase.make(database().db)
                )
              )
            )
          )
        )
      );
      await database().pool.query(`delete from auth."user" where id = $1`, [
        account,
      ]);

      expect(await accountCreatedEvents(account)).toEqual(recorded);
    });

    test("rolls the first account-link claim back with a failed event write", async () => {
      const account = customerAccountIdSchema.make(uniqueId());
      const dotyposCustomerId = uniqueDotyposId();
      await insertAuthUser(account, testEmailAddress(`r-${account}`));
      const cleanup = await rejectCustomerEventInserts(
        database().pool,
        `new.dotypos_customer_id = '${dotyposCustomerId}'`
      );
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const links = yield* CustomerAccountLinkRepository;
          return yield* Effect.result(links.claim(account, dotyposCustomerId));
        }).pipe(Effect.provide(makeRepositoryLayer()))
      ).finally(cleanup);

      expect(result._tag).toBe("Failure");
      expect(await accountDotyposCustomerId(account)).toBeNull();
      expect(await accountCreatedEvents(account)).toEqual([]);

      const retry = await Effect.runPromise(
        Effect.gen(function* () {
          const links = yield* CustomerAccountLinkRepository;
          return yield* links.claim(account, dotyposCustomerId);
        }).pipe(Effect.provide(makeRepositoryLayer()))
      );
      expect(retry).toEqual({
        kind: "linked",
        customerId: dotyposCustomerId,
        created: true,
      });
    });

    test("keeps an account's link without recording it again", async () => {
      const layer = makeRepositoryLayer();
      const account = customerAccountIdSchema.make(uniqueId());
      const linkedCustomer = uniqueDotyposId();
      await insertAuthUser(account, testEmailAddress(`j-${account}`));
      await accountColumn(account, linkedCustomer);

      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const links = yield* CustomerAccountLinkRepository;
          return {
            found: yield* links.find(account),
            claims: [
              yield* links.claim(account, linkedCustomer),
              yield* links.claim(account, uniqueDotyposId()),
            ],
          };
        }).pipe(Effect.provide(layer))
      );

      expect(outcome.found).toBe(linkedCustomer);
      for (const claim of outcome.claims) {
        expect(claim).toEqual({
          kind: "linked",
          customerId: linkedCustomer,
          created: false,
        });
      }
      expect(await accountCreatedEvents(account)).toHaveLength(0);
    });

    test("records no account creation when an existing customer first signs in", async () => {
      const account = customerAccountIdSchema.make(uniqueId());
      const customer = uniqueDotyposId();
      // #764 linked the silent login to its customer; its owner then
      // verifies it and completes the profile.
      await Effect.runPromise(
        workspaceFixtures(database().db).account("account-link", {
          id: account,
          email: testEmailAddress(`l-${account}`),
          legacy: true,
          linkedCustomer: DotyposCustomerIdSchema.make(customer),
        })
      );

      const claimed = await Effect.runPromise(
        Effect.gen(function* () {
          const links = yield* CustomerAccountLinkRepository;
          return yield* links.claim(account, customer);
        }).pipe(Effect.provide(makeRepositoryLayer()))
      );

      expect(claimed).toEqual({
        kind: "linked",
        customerId: customer,
        created: false,
      });
      expect(await accountCreatedEvents(account)).toEqual([]);
    });

    test("links an unlinked existing customer's account without recording its creation", async () => {
      const account = customerAccountIdSchema.make(uniqueId());
      const customer = uniqueDotyposId();
      // #764 made the silent login but lost the link to a conflict; once the
      // customer is free, its owner signs in and claims it.
      await insertAuthUser(account, testEmailAddress(`u-${account}`));
      await database().pool.query(
        `update customer_accounts set legacy = true where id = $1`,
        [account]
      );

      const claimed = await Effect.runPromise(
        Effect.gen(function* () {
          const links = yield* CustomerAccountLinkRepository;
          return yield* links.claim(account, customer);
        }).pipe(Effect.provide(makeRepositoryLayer()))
      );

      expect(claimed).toEqual({
        kind: "linked",
        customerId: customer,
        created: true,
      });
      expect(await accountDotyposCustomerId(account)).toBe(customer);
      expect(await accountCreatedEvents(account)).toEqual([]);
    });

    test("lets exactly one of two accounts racing for a customer link it", async () => {
      const layer = makeRepositoryLayer();
      const first = customerAccountIdSchema.make(uniqueId());
      const second = customerAccountIdSchema.make(uniqueId());
      const dotyposCustomerId = uniqueDotyposId();
      await insertAuthUser(first, testEmailAddress(`k-${first}`));
      await insertAuthUser(second, testEmailAddress(`l-${second}`));

      const claims = await Effect.runPromise(
        Effect.gen(function* () {
          const links = yield* CustomerAccountLinkRepository;
          return yield* Effect.all(
            [
              links.claim(first, dotyposCustomerId),
              links.claim(second, dotyposCustomerId),
            ],
            { concurrency: "unbounded" }
          );
        }).pipe(Effect.provide(layer))
      );

      expect(claims.map((claim) => claim.kind).sort()).toEqual([
        "claimed",
        "linked",
      ]);
      const winner = claims[0]?.kind === "linked" ? first : second;
      const loser = winner === first ? second : first;
      expect(await accountDotyposCustomerId(winner)).toBe(dotyposCustomerId);
      expect(await accountDotyposCustomerId(loser)).toBeNull();
      expect(await accountCreatedEvents(loser)).toHaveLength(0);
    });

    test("frees a deleted account's customer for another account", async () => {
      const layer = makeRepositoryLayer();
      const deleted = customerAccountIdSchema.make(uniqueId());
      const claimant = customerAccountIdSchema.make(uniqueId());
      const dotyposCustomerId = uniqueDotyposId();
      await insertAuthUser(deleted, testEmailAddress(`m-${deleted}`));
      await insertAuthUser(claimant, testEmailAddress(`n-${claimant}`));

      const claim = await Effect.runPromise(
        Effect.gen(function* () {
          const links = yield* CustomerAccountLinkRepository;
          const accounts = yield* CustomerAccountRepository;
          yield* links.claim(deleted, dotyposCustomerId);
          const whileLinked = yield* links.claim(claimant, dotyposCustomerId);
          expect(whileLinked).toEqual({ kind: "claimed" });
          yield* accounts.tombstone(deleted, Temporal.Now.instant());
          return yield* links.claim(claimant, dotyposCustomerId);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              layer,
              CustomerAccountRepository.Default.pipe(
                Layer.provide(database().layer)
              )
            )
          )
        )
      );

      expect(claim).toEqual({
        kind: "linked",
        customerId: dotyposCustomerId,
        created: true,
      });
      expect(await accountDotyposCustomerId(deleted)).toBeNull();
      expect(await accountDotyposCustomerId(claimant)).toBe(dotyposCustomerId);
    });
    test("orphan sweeping skips accounts with pending provisioning", async () => {
      const pendingAccount = customerAccountIdSchema.make(uniqueId());
      const ordinaryAccount = customerAccountIdSchema.make(uniqueId());
      const intentId = uniqueId();
      const customerId = uniqueDotyposId();
      await insertAuthUser(
        pendingAccount,
        testEmailAddress(`orphan-pending-${pendingAccount}`)
      );
      await insertAuthUser(
        ordinaryAccount,
        testEmailAddress(`orphan-empty-${ordinaryAccount}`)
      );
      await database().pool.query(
        `update customer_accounts
          set created_at = now() - interval '2 days'
          where id = any($1::text[])`,
        [[pendingAccount, ordinaryAccount]]
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const links = yield* CustomerAccountLinkRepository;
          yield* links.reserve(pendingAccount, { id: intentId, customerId });
        }).pipe(Effect.provide(makeRepositoryLayer()))
      );
      await database().pool.query(
        `delete from auth."user" where id = any($1::text[])`,
        [[pendingAccount, ordinaryAccount]]
      );

      const swept = await Effect.runPromise(
        tombstoneOrphanedAccounts(database().db, sql`now()`)
      );
      const { rows } = await database().pool.query<{
        id: string;
        deleted_at: string | null;
        provisioning_id: string | null;
        pending_dotypos_customer_id: string | null;
      }>(
        `select id, deleted_at, provisioning_id, pending_dotypos_customer_id
          from customer_accounts where id = any($1::text[])`,
        [[pendingAccount, ordinaryAccount]]
      );
      const pendingRow = rows.find((row) => row.id === pendingAccount);
      const ordinaryRow = rows.find((row) => row.id === ordinaryAccount);

      expect(swept).toBe(1);
      expect(pendingRow?.deleted_at).toBeNull();
      expect(pendingRow?.provisioning_id).toBe(intentId);
      expect(pendingRow?.pending_dotypos_customer_id).toBe(customerId);
      expect(ordinaryRow?.deleted_at).not.toBeNull();
      expect(ordinaryRow?.provisioning_id).toBeNull();
      expect(ordinaryRow?.pending_dotypos_customer_id).toBeNull();
    });
  }
);

async function accountCreatedEvents(accountId: string) {
  const { rows } = await database().pool.query<{
    dotypos_customer_id: string;
    occurred_at: string;
  }>(
    `select dotypos_customer_id, occurred_at from customer_events
      where kind = 'account-created' and customer_account_id = $1`,
    [accountId]
  );
  return rows;
}

async function accountCreatedAt(accountId: string) {
  const { rows } = await database().pool.query<{ created_at: string }>(
    "select created_at from customer_accounts where id = $1",
    [accountId]
  );
  const [account] = rows;
  if (!account) {
    throw new Error("Expected a customer account with a creation date");
  }
  return account.created_at;
}

async function accountDotyposCustomerId(accountId: string) {
  const { rows } = await database().pool.query<{
    dotypos_customer_id: string | null;
  }>("select dotypos_customer_id from customer_accounts where id = $1", [
    accountId,
  ]);
  return rows[0]?.dotypos_customer_id;
}

function uniqueDotyposId() {
  return DotyposCustomerIdSchema.make(
    `${Math.floor(Math.random() * 900000) + 100000}${Math.floor(
      Math.random() * 900
    )}`
  );
}

async function accountColumn(accountId: string, dotyposCustomerId: string) {
  await database().pool.query(
    "update customer_accounts set dotypos_customer_id = $2 where id = $1",
    [accountId, dotyposCustomerId]
  );
}
