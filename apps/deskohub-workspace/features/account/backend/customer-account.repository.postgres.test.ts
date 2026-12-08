import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { getSavedCardCustomerReference } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-customer-reference";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  holdPostgresTransaction,
  waitForPostgresLockWaiter,
} from "@/shared/testing/workspace-postgres-lock-waiters.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  type CustomerAccountId,
  customerAccountIdSchema,
} from "../customer-account";
import {
  CustomerAccountRepository,
  ensureCustomerAccount,
} from "./customer-account.repository";

const testDatabase = await connectWorkspacePostgresTestDatabase();
const database = () => requireTestDatabase(testDatabase);

const isLegacy = async (accountId: string) => {
  const { rows } = await database().pool.query<{ legacy: boolean }>(
    "select legacy from customer_accounts where id = $1",
    [accountId]
  );
  return rows[0]?.legacy;
};

const accountRepositoryLayer = () =>
  CustomerAccountRepository.Default.pipe(
    Layer.provide(
      Layer.succeed(WorkspaceDatabase, WorkspaceDatabase.make(database().db))
    )
  );

const insertActiveCard = async (account: CustomerAccountId) => {
  const contractId = `dh${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  await database().pool.query(
    `insert into customer_card_contracts
       (customer_account_id, provider_customer_id, provider_contract_id)
     values ($1, $2, $3)`,
    [account, getSavedCardCustomerReference(account), contractId]
  );
  return contractId;
};

const readCardStates = async (contractIds: readonly string[]) => {
  const { rows } = await database().pool.query<{
    provider_contract_id: string;
    state: string;
  }>(
    `select provider_contract_id, state from customer_card_contracts
      where provider_contract_id = any($1::text[])`,
    [contractIds]
  );
  return Object.fromEntries(
    rows.map((row) => [row.provider_contract_id, row.state])
  );
};

const isTombstoned = async (accountId: string) => {
  const { rows } = await database().pool.query<{ tombstoned: boolean }>(
    "select deleted_at is not null as tombstoned from customer_accounts where id = $1",
    [accountId]
  );
  return rows[0]?.tombstoned;
};

describe.skipIf(!testDatabase)(
  "CustomerAccountRepository on disposable Postgres",
  () => {
    test("creates a sign-up's account as a new one", async () => {
      const account = customerAccountIdSchema.make(crypto.randomUUID());
      await Effect.runPromise(
        ensureCustomerAccount(account).pipe(Effect.provide(database().layer))
      );
      expect(await isLegacy(account)).toBe(false);
    });

    test("creates a missing account's tombstone as a new one", async () => {
      const account = customerAccountIdSchema.make(crypto.randomUUID());
      await Effect.runPromise(
        Effect.flatMap(CustomerAccountRepository, (accounts) =>
          accounts.tombstone(account, Temporal.Now.instant())
        ).pipe(Effect.provide(accountRepositoryLayer()))
      );
      expect(await isLegacy(account)).toBe(false);
    });

    test("removes the account's saved cards in its tombstone transaction", async () => {
      const account = customerAccountIdSchema.make(crypto.randomUUID());
      const other = customerAccountIdSchema.make(crypto.randomUUID());
      for (const id of [account, other]) {
        await Effect.runPromise(
          workspaceFixtures(database().db).account("tombstone-cards", { id })
        );
      }
      const lockedCard = await insertActiveCard(account);
      const secondCard = await insertActiveCard(account);
      const othersCard = await insertActiveCard(other);

      // Another transaction holds one of the account's cards, so the
      // tombstone stops at its card update with its account write pending.
      const holder = await holdPostgresTransaction(
        database().pool,
        "select 1 from customer_card_contracts where provider_contract_id = $1 for update",
        [lockedCard]
      );
      const tombstone = Effect.runPromise(
        Effect.flatMap(CustomerAccountRepository, (accounts) =>
          accounts.tombstone(account, Temporal.Now.instant())
        ).pipe(Effect.provide(accountRepositoryLayer()))
      );
      try {
        await waitForPostgresLockWaiter(database().pool, {
          condition: "$1::int = any(pg_blocking_pids(pid))",
          values: [holder.pid],
          description: "the tombstone's saved-card update",
        });
        expect(await isTombstoned(account)).toBe(false);
      } finally {
        await holder.commit();
      }
      await tombstone;

      expect(await isTombstoned(account)).toBe(true);
      expect(
        await readCardStates([lockedCard, secondCard, othersCard])
      ).toEqual({
        [lockedCard]: "removed",
        [secondCard]: "removed",
        [othersCard]: "active",
      });
      expect(await isTombstoned(other)).toBe(false);
    });
  }
);
