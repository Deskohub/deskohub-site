import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  NexiContractIdSchema,
  NexiOrderIdSchema,
  NexiService,
} from "@deskohub/nexi";
import { SavedCardService } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card.service";
import { SavedCardContractRepository } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-contract.repository";
import { getSavedCardCustomerReference } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-customer-reference";
import { settleSavedCardNotification } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-notification";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { customerAccountIdSchema } from "../../customer-account";
import { CustomerAccountLinkRepository } from "../customer-account-link.repository";
import { waitForAccountAdvisoryLockWait } from "../customer-account-lock.test-utils";
import { CustomerAccountSections } from "../customer-account-sections";
import { CustomerAuthentication } from "../customer-authentication.service";

const testDatabase = await connectWorkspacePostgresTestDatabase();
const database = () => requireTestDatabase(testDatabase);

const securityToken = "synthetic-security-token";
const randomHex = (length: number) =>
  crypto.randomUUID().replaceAll("-", "").slice(0, length);

/** A pending enrollment of a new account. */
const insertEnrollment = async () => {
  const account = customerAccountIdSchema.make(crypto.randomUUID());
  await Effect.runPromise(
    workspaceFixtures(database().db).account("saved-card-notification", {
      id: account,
    })
  );
  const orderId = NexiOrderIdSchema.make(`dhcard${randomHex(12)}`);
  const contractId = NexiContractIdSchema.make(`dh${randomHex(12)}`);
  await database().pool.query(
    `insert into customer_card_enrollments
       (customer_account_id, order_id, provider_customer_id,
        provider_contract_id, security_token_digest)
     values ($1, $2, $3, $4, $5)`,
    [
      account,
      orderId,
      getSavedCardCustomerReference(account),
      contractId,
      createHash("sha256").update(securityToken).digest("hex"),
    ]
  );
  return { account, orderId, contractId };
};

type Enrollment = Awaited<ReturnType<typeof insertEnrollment>>;

const stored = async ({ account }: Enrollment) => {
  const [enrollments, contracts] = await Promise.all([
    database().pool.query<{ state: string }>(
      "select state from customer_card_enrollments where customer_account_id = $1",
      [account]
    ),
    database().pool.query<{ provider_contract_id: string; state: string }>(
      "select provider_contract_id, state from customer_card_contracts where customer_account_id = $1",
      [account]
    ),
  ]);
  return { enrollments: enrollments.rows, contracts: contracts.rows };
};

interface Gate {
  readonly entered: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
}

/** Nexi with the card verified and listed; `gate` holds each order lookup. */
const verifiedAtNexi = (
  { orderId, contractId }: Enrollment,
  lookups: string[],
  gate: Gate
) =>
  Layer.mock(NexiService)({
    getOrder: () =>
      Effect.gen(function* () {
        lookups.push(orderId);
        yield* Deferred.succeed(gate.entered, undefined);
        yield* Deferred.await(gate.release);
        return {
          orderId,
          operations: [
            {
              orderId,
              operationType: "CARD_VERIFICATION",
              operationResult: "EXECUTED",
              amount: "0",
            },
          ],
        };
      }),
    listCustomerContracts: () =>
      Effect.succeed([{ contractId, contractType: "CIT" as const }]),
  });

/** One process's saved cards, sharing only the database with another's. */
const savedCards = (nexi: Layer.Layer<NexiService>) => {
  const lock = WorkspaceDatabaseAdvisoryLock.makeLayer(database().databasePool);
  const repositories = Layer.mergeAll(
    CustomerAccountLinkRepository.Default,
    SavedCardContractRepository.Default
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(WorkspaceDatabase, WorkspaceDatabase.make(database().db)),
        lock
      )
    )
  );
  return SavedCardService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        nexi,
        repositories,
        CustomerAccountSections.Default.pipe(
          Layer.provide(
            Layer.mergeAll(repositories, lock, CustomerAuthentication.NoSession)
          )
        )
      )
    )
  );
};

/** Nexi's notification, or why it was refused. */
const notification = ({ orderId }: Enrollment) =>
  settleSavedCardNotification(
    new Request("https://workspace.test/notification", {
      method: "POST",
      body: JSON.stringify({ securityToken, operation: { orderId } }),
    })
  ).pipe(
    Effect.as("acknowledged"),
    Effect.catchTag("WebhookRefusal", ({ code }) => Effect.succeed(code))
  );

/** The customer coming back from Nexi's page. */
const customerReturn = ({ account, orderId }: Enrollment) =>
  Effect.flatMap(SavedCardService, (cards) =>
    cards.verifyEnrollment(account, orderId)
  );

describe.skipIf(!testDatabase)(
  "Settling one enrollment twice at once on the real account lock",
  () => {
    test.each([
      [
        "two notifications",
        notification,
        notification,
        ["acknowledged", "acknowledged"],
      ],
      [
        "a notification, then the customer's return",
        notification,
        customerReturn,
        ["acknowledged", "confirmed"],
      ],
      [
        "the customer's return, then a notification",
        customerReturn,
        notification,
        ["confirmed", "acknowledged"],
      ],
    ])(
      "%s save one card and both succeed",
      async (_name, first, second, answers) => {
        const enrollment = await insertEnrollment();
        const lookups: string[] = [];

        const settled = await Effect.runPromise(
          Effect.gen(function* () {
            const gate: Gate = {
              entered: yield* Deferred.make<void>(),
              release: yield* Deferred.make<void>(),
            };
            const run = <A, E>(
              settle: (
                enrollment: Enrollment
              ) => Effect.Effect<A, E, SavedCardService>
            ) =>
              settle(enrollment).pipe(
                Effect.provide(
                  savedCards(verifiedAtNexi(enrollment, lookups, gate))
                )
              );

            // The first holds the account while it asks Nexi.
            const holder = yield* Effect.forkChild(run(first));
            yield* Deferred.await(gate.entered);
            const waiter = yield* Effect.forkChild(run(second));
            yield* Effect.promise(() =>
              waitForAccountAdvisoryLockWait(
                database().pool,
                enrollment.account
              )
            );
            yield* Deferred.succeed(gate.release, undefined);
            return [yield* Fiber.join(holder), yield* Fiber.join(waiter)];
          })
        );

        expect(settled).toEqual(answers);
        expect(await stored(enrollment)).toEqual({
          enrollments: [{ state: "confirmed" }],
          contracts: [
            { provider_contract_id: enrollment.contractId, state: "active" },
          ],
        });
        // The one that waited found the enrollment confirmed.
        expect(lookups).toEqual([enrollment.orderId]);
      }
    );
  }
);
