import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import {
  type NexiContractId,
  NexiContractIdSchema,
  type NexiOrderId,
  NexiOrderIdSchema,
} from "@deskohub/nexi";
import {
  removeSavedCardsForAccount,
  SavedCardContractRepository,
} from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-contract.repository";
import { getSavedCardCustomerReference } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-customer-reference";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  type CustomerAccountId,
  customerAccountIdSchema,
} from "../../customer-account";

const testDatabase = await connectWorkspacePostgresTestDatabase();
const database = () => requireTestDatabase(testDatabase);

const randomHex = () => crypto.randomUUID().replaceAll("-", "");
const newOrderId = () => NexiOrderIdSchema.make(`dhcard${randomHex()}`);
const newContractId = () =>
  NexiContractIdSchema.make(`dh${randomHex().slice(0, 16)}`);
const tokenDigest = "a".repeat(64);

/** A login with its account, which the card tables reference. */
const insertAccount = async () => {
  const id = customerAccountIdSchema.make(crypto.randomUUID());
  await Effect.runPromise(
    workspaceFixtures(database().db).account("saved-card", { id })
  );
  return id;
};

type EnrollmentRowInput = {
  readonly account: CustomerAccountId;
  readonly orderId?: NexiOrderId;
  readonly contractId?: NexiContractId;
  readonly digest?: string;
  readonly state?: string;
  readonly failureCode?: string | null;
  /** Age of the row in minutes, for both its creation and its last attempt. */
  readonly ageMinutes?: number;
};

/** Inserts an enrollment row directly, so constraints are tested in SQL. */
const insertEnrollmentRow = ({
  account,
  orderId = newOrderId(),
  contractId = newContractId(),
  digest = tokenDigest,
  state = "pending",
  failureCode = null,
  ageMinutes = 0,
}: EnrollmentRowInput) =>
  database().pool.query(
    `insert into customer_card_enrollments
       (customer_account_id, order_id, provider_customer_id,
        provider_contract_id, security_token_digest, state, failure_code,
        created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7,
       now() - make_interval(mins => $8::int),
       now() - make_interval(mins => $8::int))`,
    [
      account,
      orderId,
      getSavedCardCustomerReference(account),
      contractId,
      digest,
      state,
      failureCode,
      ageMinutes,
    ]
  );

type ContractRowInput = {
  readonly account: CustomerAccountId;
  readonly contractId?: NexiContractId;
  readonly customerId?: string;
  readonly state?: string;
  readonly circuit?: string | null;
  readonly suffix?: string | null;
};

const insertContractRow = ({
  account,
  contractId = newContractId(),
  customerId = getSavedCardCustomerReference(account),
  state = "active",
  circuit = null,
  suffix = null,
}: ContractRowInput) =>
  database().pool.query(
    `insert into customer_card_contracts
       (customer_account_id, provider_customer_id, provider_contract_id,
        state, display_circuit, display_suffix)
     values ($1, $2, $3, $4, $5, $6)`,
    [account, customerId, contractId, state, circuit, suffix]
  );

const readEnrollment = async (orderId: NexiOrderId) => {
  const { rows } = await database().pool.query<{
    customer_account_id: string;
    state: string;
    failure_code: string | null;
    updated_at: Date;
  }>(
    `select customer_account_id, state, failure_code, updated_at
       from customer_card_enrollments where order_id = $1`,
    [orderId]
  );
  return rows[0];
};

const readContract = async (contractId: NexiContractId) => {
  const { rows } = await database().pool.query<{
    customer_account_id: string;
    state: string;
    display_circuit: string | null;
    display_suffix: string | null;
    updated_at: Date;
  }>(
    `select customer_account_id, state, display_circuit, display_suffix,
            updated_at
       from customer_card_contracts where provider_contract_id = $1`,
    [contractId]
  );
  return rows[0];
};

const runWithRepository = <A, E>(
  program: (
    repository: SavedCardContractRepository["Service"]
  ) => Effect.Effect<A, E>
) =>
  Effect.runPromise(
    Effect.flatMap(SavedCardContractRepository, program).pipe(
      Effect.provide(
        SavedCardContractRepository.Default.pipe(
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

describe.skipIf(!testDatabase)(
  "Saved-card tables on disposable Postgres",
  () => {
    test("accepts only a 64-character lowercase hex security token digest", async () => {
      const account = await insertAccount();
      for (const digest of [
        "A".repeat(64),
        "a".repeat(63),
        "a".repeat(65),
        "g".repeat(64),
      ]) {
        await expect(
          insertEnrollmentRow({ account, digest })
        ).rejects.toMatchObject({
          constraint: "customer_card_enrollments_security_token_digest_check",
        });
      }
      await insertEnrollmentRow({
        account,
        digest: "0123456789abcdef".repeat(4),
      });
    });

    test("accepts only the known enrollment and contract states", async () => {
      const account = await insertAccount();
      await expect(
        insertEnrollmentRow({
          account,
          state: "superseded",
          failureCode: "enrollment.superseded",
        })
      ).rejects.toMatchObject({
        constraint: "customer_card_enrollments_state_check",
      });
      await expect(
        insertContractRow({ account, state: "deleted" })
      ).rejects.toMatchObject({
        constraint: "customer_card_contracts_state_check",
      });
      for (const state of ["pending", "confirmed"]) {
        await insertEnrollmentRow({ account, state });
      }
      for (const state of ["failed", "cancelled"]) {
        await insertEnrollmentRow({
          account,
          state,
          failureCode: "enrollment.x",
        });
      }
      for (const state of ["active", "removed"]) {
        await insertContractRow({ account, state });
      }
    });

    test("requires a failure code on failed and cancelled enrollments", async () => {
      const account = await insertAccount();
      for (const state of ["failed", "cancelled"]) {
        for (const failureCode of [null, "", "  "]) {
          await expect(
            insertEnrollmentRow({ account, state, failureCode })
          ).rejects.toMatchObject({
            constraint: "customer_card_enrollments_failure_code_check",
          });
        }
      }
      await insertEnrollmentRow({
        account,
        state: "pending",
        failureCode: null,
      });
      await insertEnrollmentRow({
        account,
        state: "confirmed",
        failureCode: null,
      });
    });

    test("keeps provider references non-blank", async () => {
      const account = await insertAccount();
      await expect(
        insertContractRow({ account, customerId: " " })
      ).rejects.toMatchObject({
        constraint: "customer_card_contracts_provider_customer_check",
      });
      await expect(
        insertContractRow({
          account,
          contractId: NexiContractIdSchema.make(" "),
        })
      ).rejects.toMatchObject({
        constraint: "customer_card_contracts_provider_contract_check",
      });
    });

    test("stores only a short card circuit and at most four suffix digits", async () => {
      const account = await insertAccount();
      for (const circuit of ["visa", "VISA-1", "A".repeat(21), ""]) {
        await expect(
          insertContractRow({ account, circuit })
        ).rejects.toMatchObject({
          constraint: "customer_card_contracts_display_circuit_check",
        });
      }
      for (const suffix of ["12345", "42a4", "", "4242 "]) {
        await expect(
          insertContractRow({ account, suffix })
        ).rejects.toMatchObject({
          constraint: "customer_card_contracts_display_suffix_check",
        });
      }
      await insertContractRow({ account, circuit: "VISA", suffix: "4242" });
      await insertContractRow({ account, circuit: "MASTER_CARD", suffix: "7" });
      await insertContractRow({ account, circuit: null, suffix: null });
    });

    test("keeps contract and order ids unique across accounts", async () => {
      const first = await insertAccount();
      const second = await insertAccount();
      const contractId = newContractId();
      const orderId = newOrderId();
      await insertContractRow({ account: first, contractId });
      await insertEnrollmentRow({ account: first, orderId });

      await expect(
        insertContractRow({ account: second, contractId })
      ).rejects.toMatchObject({
        constraint: "customer_card_contracts_provider_contract_unique_idx",
      });
      await expect(
        insertEnrollmentRow({ account: second, orderId })
      ).rejects.toMatchObject({
        constraint: "customer_card_enrollments_order_unique_idx",
      });
    });

    test("removes a login's cards and enrollments with the login", async () => {
      const removed = await insertAccount();
      const kept = await insertAccount();
      for (const account of [removed, kept]) {
        await insertContractRow({ account });
        await insertEnrollmentRow({ account });
      }

      await database().pool.query(`delete from auth."user" where id = $1`, [
        removed,
      ]);

      const remaining = async (account: CustomerAccountId) => {
        const { rows } = await database().pool.query<{
          contracts: number;
          enrollments: number;
        }>(
          `select
           (select count(*)::int from customer_card_contracts
             where customer_account_id = $1) as contracts,
           (select count(*)::int from customer_card_enrollments
             where customer_account_id = $1) as enrollments`,
          [account]
        );
        return rows[0];
      };
      expect(await remaining(removed)).toEqual({
        contracts: 0,
        enrollments: 0,
      });
      expect(await remaining(kept)).toEqual({ contracts: 1, enrollments: 1 });
    });
  }
);

describe.skipIf(!testDatabase)(
  "SavedCardContractRepository on disposable Postgres",
  () => {
    test("changes an enrollment only under its own account", async () => {
      const owner = await insertAccount();
      const other = await insertAccount();
      const orderId = newOrderId();
      await runWithRepository((repository) =>
        repository.createEnrollment({
          customerAccountId: owner,
          orderId,
          providerCustomerId: getSavedCardCustomerReference(owner),
          providerContractId: newContractId(),
          securityTokenDigest: tokenDigest,
        })
      );
      const created = await readEnrollment(orderId);
      expect(created).toMatchObject({
        customer_account_id: owner,
        state: "pending",
        failure_code: null,
      });

      const otherKey = { orderId, customerAccountId: other };
      await runWithRepository((repository) =>
        Effect.gen(function* () {
          yield* repository.closeEnrollment({
            ...otherKey,
            state: "failed",
            failureCode: "enrollment.abandoned",
          });
          yield* repository.confirmEnrollment(otherKey);
          yield* repository.touchEnrollment(otherKey);
        })
      );
      expect(await readEnrollment(orderId)).toEqual(created);

      const listed = await runWithRepository((repository) =>
        Effect.all([
          repository.listEnrollments(owner),
          repository.listEnrollments(other),
        ])
      );
      expect(listed[0].map((row) => row.orderId)).toEqual([orderId]);
      expect(listed[1]).toEqual([]);
    });

    test("finds an enrollment by its order id alone, with its owner", async () => {
      const first = await insertAccount();
      const second = await insertAccount();
      const firstOrder = newOrderId();
      const secondOrder = newOrderId();
      await insertEnrollmentRow({ account: first, orderId: firstOrder });
      await insertEnrollmentRow({
        account: second,
        orderId: secondOrder,
        state: "failed",
        failureCode: "enrollment.abandoned",
      });

      const [found, foundOther, missing] = await runWithRepository(
        (repository) =>
          Effect.all([
            repository.findEnrollmentByOrderId(firstOrder),
            repository.findEnrollmentByOrderId(secondOrder),
            repository.findEnrollmentByOrderId(newOrderId()),
          ])
      );
      expect(found).toMatchObject({
        orderId: firstOrder,
        customerAccountId: first,
        state: "pending",
      });
      expect(foundOther).toMatchObject({
        orderId: secondOrder,
        customerAccountId: second,
        state: "failed",
      });
      expect(missing).toBeNull();
    });

    test("closes only a pending enrollment and confirms one from any state", async () => {
      const account = await insertAccount();
      const closed = newOrderId();
      const confirmedDirectly = newOrderId();
      await insertEnrollmentRow({ account, orderId: closed });
      await insertEnrollmentRow({ account, orderId: confirmedDirectly });
      const key = { orderId: closed, customerAccountId: account };

      await runWithRepository((repository) =>
        Effect.gen(function* () {
          yield* repository.closeEnrollment({
            ...key,
            state: "cancelled",
            failureCode: "enrollment.provider_cancelled",
          });
          // A second close keeps the first outcome.
          yield* repository.closeEnrollment({
            ...key,
            state: "failed",
            failureCode: "enrollment.abandoned",
          });
        })
      );
      expect(await readEnrollment(closed)).toMatchObject({
        state: "cancelled",
        failure_code: "enrollment.provider_cancelled",
      });

      // A late provider success still confirms the cancelled enrollment.
      await runWithRepository((repository) =>
        Effect.all([
          repository.confirmEnrollment(key),
          repository.confirmEnrollment({
            orderId: confirmedDirectly,
            customerAccountId: account,
          }),
        ])
      );
      expect(await readEnrollment(closed)).toMatchObject({
        state: "confirmed",
        failure_code: null,
      });
      expect(await readEnrollment(confirmedDirectly)).toMatchObject({
        state: "confirmed",
      });

      await runWithRepository((repository) =>
        repository.closeEnrollment({
          ...key,
          state: "failed",
          failureCode: "enrollment.unresolved",
        })
      );
      expect(await readEnrollment(closed)).toMatchObject({
        state: "confirmed",
        failure_code: null,
      });
    });

    test("counts only the account's pending enrollments started within 30 minutes", async () => {
      const account = await insertAccount();
      const other = await insertAccount();
      await insertEnrollmentRow({ account, ageMinutes: 0 });
      await insertEnrollmentRow({ account, ageMinutes: 29 });
      await insertEnrollmentRow({ account, ageMinutes: 31 });
      await insertEnrollmentRow({ account, state: "confirmed" });
      await insertEnrollmentRow({
        account,
        state: "failed",
        failureCode: "enrollment.abandoned",
      });
      await insertEnrollmentRow({
        account,
        state: "cancelled",
        failureCode: "enrollment.provider_cancelled",
      });
      await insertEnrollmentRow({ account: other });

      const counts = await runWithRepository((repository) =>
        Effect.all([
          repository.countRecentPendingEnrollments(account),
          repository.countRecentPendingEnrollments(other),
        ])
      );
      expect(counts).toEqual([2, 1]);
    });

    test("lists enrollments by last attempt, then contract id, and a touch moves one last", async () => {
      const account = await insertAccount();
      const oldest = {
        orderId: newOrderId(),
        contractId: NexiContractIdSchema.make(`dhz${randomHex().slice(0, 12)}`),
      };
      const tiedLater = {
        orderId: newOrderId(),
        contractId: NexiContractIdSchema.make(`dhb${randomHex().slice(0, 12)}`),
      };
      const tiedEarlier = {
        orderId: newOrderId(),
        contractId: NexiContractIdSchema.make(`dha${randomHex().slice(0, 12)}`),
      };
      await insertEnrollmentRow({ account, ...oldest, ageMinutes: 20 });
      await insertEnrollmentRow({ account, ...tiedLater, ageMinutes: 10 });
      await insertEnrollmentRow({ account, ...tiedEarlier, ageMinutes: 10 });
      // Rows inserted in separate statements get distinct `now()`; tie two.
      await database().pool.query(
        `update customer_card_enrollments
            set updated_at = (select updated_at from customer_card_enrollments
                               where order_id = $1)
          where order_id = $2`,
        [tiedLater.orderId, tiedEarlier.orderId]
      );

      const listOrderIds = () =>
        runWithRepository((repository) =>
          repository.listEnrollments(account)
        ).then((rows) => rows.map((row) => row.orderId));
      expect(await listOrderIds()).toEqual([
        oldest.orderId,
        tiedEarlier.orderId,
        tiedLater.orderId,
      ]);

      await runWithRepository((repository) =>
        repository.touchEnrollment({
          orderId: oldest.orderId,
          customerAccountId: account,
        })
      );
      expect(await listOrderIds()).toEqual([
        tiedEarlier.orderId,
        tiedLater.orderId,
        oldest.orderId,
      ]);
    });

    test("records a contract once and never brings back a removed one", async () => {
      const owner = await insertAccount();
      const other = await insertAccount();
      const contractId = newContractId();
      const ownerContract = {
        customerAccountId: owner,
        providerCustomerId: getSavedCardCustomerReference(owner),
        providerContractId: contractId,
      };

      await runWithRepository((repository) =>
        Effect.gen(function* () {
          yield* repository.saveActiveContract({
            ...ownerContract,
            displayCircuit: "VISA",
            displaySuffix: "4242",
          });
          yield* repository.saveActiveContract({
            ...ownerContract,
            displayCircuit: "MC",
            displaySuffix: "1111",
          });
        })
      );
      const saved = await readContract(contractId);
      expect(saved).toMatchObject({
        customer_account_id: owner,
        state: "active",
        display_circuit: "VISA",
        display_suffix: "4242",
      });

      // Another account presenting the same contract id changes nothing.
      await runWithRepository((repository) =>
        repository.saveActiveContract({
          customerAccountId: other,
          providerCustomerId: getSavedCardCustomerReference(other),
          providerContractId: contractId,
        })
      );
      expect(await readContract(contractId)).toEqual(saved);

      await runWithRepository((repository) =>
        Effect.gen(function* () {
          yield* repository.markContractRemoved({
            customerAccountId: owner,
            providerContractId: contractId,
          });
          yield* repository.saveActiveContract(ownerContract);
        })
      );
      expect(await readContract(contractId)).toMatchObject({
        customer_account_id: owner,
        state: "removed",
      });

      const views = await runWithRepository((repository) =>
        Effect.all([
          repository.listActiveContracts(owner),
          repository.listActiveContracts(other),
          repository.findContract({
            customerAccountId: other,
            providerContractId: contractId,
          }),
          repository.findContract({
            customerAccountId: owner,
            providerContractId: contractId,
          }),
        ])
      );
      expect(views[0]).toEqual([]);
      expect(views[1]).toEqual([]);
      expect(views[2]).toBeNull();
      expect(views[3]?.state).toBe("removed");
    });

    test("removes a contract once and only under its own account", async () => {
      const owner = await insertAccount();
      const other = await insertAccount();
      const contractId = newContractId();
      await insertContractRow({ account: owner, contractId });
      const before = await readContract(contractId);

      await runWithRepository((repository) =>
        repository.markContractRemoved({
          customerAccountId: other,
          providerContractId: contractId,
        })
      );
      expect(await readContract(contractId)).toEqual(before);

      const removeOwn = () =>
        runWithRepository((repository) =>
          repository.markContractRemoved({
            customerAccountId: owner,
            providerContractId: contractId,
          })
        );
      await removeOwn();
      const removed = await readContract(contractId);
      expect(removed?.state).toBe("removed");
      await removeOwn();
      expect(await readContract(contractId)).toEqual(removed);
    });

    test("removes every active card of one account in the caller's transaction", async () => {
      const account = await insertAccount();
      const other = await insertAccount();
      const active = [newContractId(), newContractId()];
      const alreadyRemoved = newContractId();
      const othersCard = newContractId();
      for (const contractId of active) {
        await insertContractRow({ account, contractId });
      }
      await insertContractRow({
        account,
        contractId: alreadyRemoved,
        state: "removed",
      });
      await insertContractRow({ account: other, contractId: othersCard });
      const removedBefore = await readContract(alreadyRemoved);

      await Effect.runPromise(
        removeSavedCardsForAccount(database().db, account)
      );

      for (const contractId of active) {
        expect((await readContract(contractId))?.state).toBe("removed");
      }
      expect(await readContract(alreadyRemoved)).toEqual(removedBefore);
      expect((await readContract(othersCard))?.state).toBe("active");
    });
  }
);
