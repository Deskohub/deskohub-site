import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { ExternalAPIError, NexiService } from "@deskohub/nexi";
import { SavedCardService } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card.service";
import { SavedCardContractRepository } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-contract.repository";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { ReviewAccounts } from "@/features/review-accounts";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  type CustomerAccountId,
  customerAccountIdSchema,
} from "../../customer-account";
import { CustomerAccountRepository } from "../customer-account.repository";
import { expireLinkedDotyposProfile } from "../customer-account-deletion";
import { CustomerAccountLinkRepository } from "../customer-account-link.repository";
import { waitForAccountAdvisoryLockWait } from "../customer-account-lock.test-utils";
import { CustomerAccountSections } from "../customer-account-sections";
import { CustomerAuthentication } from "../customer-authentication.service";

const testDatabase = await connectWorkspacePostgresTestDatabase();
const database = () => requireTestDatabase(testDatabase);

const insertAccount = async () => {
  const id = customerAccountIdSchema.make(crypto.randomUUID());
  await Effect.runPromise(
    workspaceFixtures(database().db).account("saved-card-deletion", { id })
  );
  return id;
};

const readDeletionMarker = async (account: CustomerAccountId) => {
  const { rows } = await database().pool.query<{
    deletion_requested_at: Date | null;
  }>(`select deletion_requested_at from auth."user" where id = $1`, [account]);
  return rows[0]?.deletion_requested_at ?? null;
};

const readEnrollments = async (account: CustomerAccountId) => {
  const { rows } = await database().pool.query<{
    order_id: string;
    state: string;
  }>(
    `select order_id, state from customer_card_enrollments
      where customer_account_id = $1`,
    [account]
  );
  return rows;
};

/** Neither deletion nor a held enrollment start reads a session. */
const unreadSession = Layer.succeed(CustomerAuthentication, {
  currentUser: Effect.die("saved-card deletion exclusion reads no session"),
});

/**
 * Nexi as scripted for one test: a hosted page that `gate` holds open until
 * released, created orders with no payment activity, a 404 for any other
 * order, and no listed contracts. Every call is recorded; a deactivation dies, since none of
 * these accounts has a card to deactivate.
 */
const scriptedNexi = (
  calls: string[],
  gate?: {
    readonly entered: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  }
) =>
  Layer.mock(NexiService)({
    createHostedPaymentPage: (input) =>
      Effect.gen(function* () {
        calls.push(`create-hosted-page:${input.orderId}`);
        if (gate) {
          yield* Deferred.succeed(gate.entered, undefined);
          yield* Deferred.await(gate.release);
        }
        return {
          orderId: input.orderId,
          hostedPage: `https://hpp.example.test/${input.orderId}`,
          securityToken: "synthetic-security-token",
        };
      }),
    getOrder: ({ orderId }) =>
      Effect.suspend(() => {
        calls.push(`get-order:${orderId}`);
        return calls.includes(`create-hosted-page:${orderId}`)
          ? Effect.succeed({ orderId, operations: [] })
          : Effect.fail(
              new ExternalAPIError({
                service: "nexi",
                operation: "getOrder",
                statusCode: 404,
              })
            );
      }),
    listCustomerContracts: () =>
      Effect.sync(() => {
        calls.push("list-contracts");
        return [];
      }),
    deactivateContract: ({ contractId }) =>
      Effect.die(`unexpected deactivation of ${contractId}`),
  });

/**
 * The repositories, the account sections on the real advisory lock, and the
 * saved-card service over the scripted Nexi, all on the disposable database.
 */
const makeLayer = (nexi: Layer.Layer<NexiService>) => {
  const lock = WorkspaceDatabaseAdvisoryLock.makeLayer(database().databasePool);
  const repositories = Layer.mergeAll(
    CustomerAccountLinkRepository.Default,
    CustomerAccountRepository.Default,
    ReviewAccounts.Default,
    SavedCardContractRepository.Default
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(WorkspaceDatabase, WorkspaceDatabase.make(database().db)),
        lock
      )
    )
  );
  const sections = CustomerAccountSections.Default.pipe(
    Layer.provide(Layer.mergeAll(repositories, lock, unreadSession))
  );
  return Layer.mergeAll(
    repositories,
    sections,
    SavedCardService.Default.pipe(
      Layer.provide(Layer.mergeAll(nexi, repositories, sections))
    )
  );
};

/**
 * Account deletion with the real account sections and the saved-card
 * service's deletion steps. The account has no Dotypos customer, avatar, or
 * invitations to remove; `deleteInvitations` lets a test hold the section.
 */
const makeDeletion = (deleteInvitations: Effect.Effect<void> = Effect.void) =>
  Effect.gen(function* () {
    const links = yield* CustomerAccountLinkRepository;
    const accounts = yield* CustomerAccountRepository;
    const reviewAccounts = yield* ReviewAccounts;
    const sections = yield* CustomerAccountSections;
    const savedCards = yield* SavedCardService;
    return expireLinkedDotyposProfile({
      isReviewAccount: reviewAccounts.isReviewAccount,
      markDeletionRequested: links.markDeletionRequested,
      findLink: links.find,
      pending: links.pending,
      reserve: links.reserve,
      deletionTarget: () => Effect.die("unexpected pending provisioning"),
      expireCustomer: () => Effect.die("the account has no Dotypos customer"),
      prepareSavedCardsDeletion: savedCards.prepareDeletion,
      deactivateSavedCards: savedCards.deactivateAllForDeletion,
      destroyAvatar: () => Effect.void,
      deleteInvitations: () => deleteInvitations,
      tombstone: accounts.tombstone,
      withActiveAccount: sections.withActiveAccount,
      anonymiseAnalyticsPerson: () => Effect.void,
    });
  });

describe.skipIf(!testDatabase)(
  "Saved-card enrollment and account deletion on the real account lock",
  () => {
    test("deletion started during an enrollment waits for it, then refuses while the enrollment is unresolved", async () => {
      const account = await insertAccount();
      const calls: string[] = [];

      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const gate = {
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          return yield* Effect.gen(function* () {
            const savedCards = yield* SavedCardService;
            const requestDeletion = yield* makeDeletion();

            // The enrollment holds the account section across its hosted
            // page request.
            const enrollment = yield* Effect.forkChild(
              savedCards.startEnrollment(account, "en-US")
            );
            yield* Deferred.await(gate.entered);

            const deletion = yield* Effect.forkChild(
              Effect.result(requestDeletion(account))
            );
            yield* Effect.promise(() =>
              waitForAccountAdvisoryLockWait(database().pool, account)
            );
            // Queued behind the enrollment, deletion has done nothing yet.
            expect(
              yield* Effect.promise(() => readDeletionMarker(account))
            ).toBeNull();
            expect(
              yield* Effect.promise(() => readEnrollments(account))
            ).toEqual([]);
            expect(calls).toHaveLength(1);

            yield* Deferred.succeed(gate.release, undefined);
            const page = yield* Fiber.join(enrollment);
            return { page, deletion: yield* Fiber.join(deletion) };
          }).pipe(Effect.provide(makeLayer(scriptedNexi(calls, gate))));
        })
      );

      const enrollments = await readEnrollments(account);
      expect(enrollments).toHaveLength(1);
      const [enrollment] = enrollments;
      expect(enrollment?.state).toBe("pending");
      expect(outcome.page.hostedPage).toBe(
        `https://hpp.example.test/${enrollment?.order_id}`
      );

      // Deletion ran after the enrollment was stored, found it pending with
      // no payment activity inside the abandonment window, and stopped
      // before marking the account.
      expect(outcome.deletion._tag).toBe("Failure");
      expect(outcome.deletion).toMatchObject({
        failure: { _tag: "SavedCardError", code: "enrollment_unresolved" },
      });
      expect(calls).toContain(`get-order:${enrollment?.order_id}`);
      expect(
        calls.filter((call) => call.startsWith("create-hosted-page:"))
      ).toEqual([`create-hosted-page:${enrollment?.order_id}`]);
      expect(await readDeletionMarker(account)).toBeNull();
    });

    test("the same request sent twice at once opens one verification", async () => {
      const account = await insertAccount();
      const calls: string[] = [];

      const repeated = await Effect.runPromise(
        Effect.gen(function* () {
          const gate = {
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          return yield* Effect.gen(function* () {
            const savedCards = yield* SavedCardService;
            const start = savedCards.startEnrollmentOnce(
              account,
              "en-US",
              "doubled-request"
            );
            const first = yield* Effect.forkChild(start);
            yield* Deferred.await(gate.entered);
            const second = yield* Effect.forkChild(Effect.flip(start));
            yield* Effect.promise(() =>
              waitForAccountAdvisoryLockWait(database().pool, account)
            );
            yield* Deferred.succeed(gate.release, undefined);
            yield* Fiber.join(first);
            return yield* Fiber.join(second);
          }).pipe(Effect.provide(makeLayer(scriptedNexi(calls, gate))));
        })
      );

      expect(repeated).toMatchObject({
        _tag: "SavedCardEnrollmentRepeatedError",
      });
      const enrollments = await readEnrollments(account);
      expect(enrollments).toHaveLength(1);
      const orderId = enrollments[0]?.order_id;
      expect(calls).toEqual([
        `get-order:${orderId}`,
        `create-hosted-page:${orderId}`,
      ]);
    });

    test("an enrollment started during a deletion waits for it, then is refused without reaching Nexi", async () => {
      const account = await insertAccount();
      const calls: string[] = [];

      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const deletionHeld = yield* Deferred.make<void>();
          const releaseDeletion = yield* Deferred.make<void>();
          return yield* Effect.gen(function* () {
            const savedCards = yield* SavedCardService;
            const requestDeletion = yield* makeDeletion(
              Deferred.succeed(deletionHeld, undefined).pipe(
                Effect.andThen(Deferred.await(releaseDeletion))
              )
            );

            // Deletion marks the account and holds its section.
            const deletion = yield* Effect.forkChild(requestDeletion(account));
            yield* Deferred.await(deletionHeld);
            expect(
              yield* Effect.promise(() => readDeletionMarker(account))
            ).not.toBeNull();

            const enrollment = yield* Effect.forkChild(
              Effect.result(savedCards.startEnrollment(account, "en-US"))
            );
            yield* Effect.promise(() =>
              waitForAccountAdvisoryLockWait(database().pool, account)
            );

            yield* Deferred.succeed(releaseDeletion, undefined);
            yield* Fiber.join(deletion);
            return yield* Fiber.join(enrollment);
          }).pipe(Effect.provide(makeLayer(scriptedNexi(calls))));
        })
      );

      expect(outcome).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "CustomerAccountAccessError",
          linkReason: "deletion-requested",
        },
      });
      // A card-less deletion reached no provider, and the refused enrollment
      // never asked Nexi for a hosted page.
      expect(calls).toEqual([]);
      expect(await readEnrollments(account)).toEqual([]);
    });
  }
);
