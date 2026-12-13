import type { DotyposCustomer, DotyposCustomerId } from "@deskohub/dotypos";
import {
  type CustomerAccountAccessError,
  type CustomerAccountId,
  customerAccountUnavailable,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { Context, Data, Effect, Layer, Match, Option } from "effect";
import { catchRecoverableCause } from "../../../shared/recoverable-cause";
import {
  type ReservationInviteeStorageError,
  ReservationInvitees,
} from "../../reservation-invitees/backend/reservation-invitees.service";
import { ReviewAccounts } from "../../review-accounts/backend/review-accounts.repository";
import { AnalyticsPersonAnonymisation } from "./analytics-person-anonymisation";
import { CustomerAccountRepository } from "./customer-account.repository";
import {
  type CustomerAccountLinkError,
  CustomerAccountLinkRepository,
} from "./customer-account-link.repository";
import {
  CustomerAccountSections,
  HeldCustomerAccount,
} from "./customer-account-sections";
import {
  CustomerAvatarAssets,
  type CustomerAvatarProviderError,
  type CustomerAvatarUnavailableError,
} from "./customer-avatar-assets";
import {
  CustomerDotyposAdapter,
  type DotyposCustomerError,
} from "./customer-dotypos-adapter.service";
import {
  type SavedCardError,
  SavedCardService,
} from "./saved-card/saved-card.service";

/**
 * A shared app-directory review account can't be deleted: later review rounds
 * sign in with the same credentials.
 */
class ReviewAccountDeletionRefusedError extends Data.TaggedError(
  "ReviewAccountDeletionRefusedError"
)<Record<never, never>> {
  override readonly message = "A review account can't be deleted.";
}

type CustomerAccountDeletionError =
  | ReviewAccountDeletionRefusedError
  | CustomerAccountAccessError
  | CustomerAccountLinkError
  | DotyposCustomerError
  | CustomerAvatarProviderError
  | CustomerAvatarUnavailableError
  | ReservationInviteeStorageError
  | SavedCardError;

/**
 * The fixed, low-cardinality fields a deletion that stays retryable logs.
 * The failure itself stays out of the log: its message and cause can carry
 * raw database or provider output.
 */
const retryableDeletionLogFields = (
  failure: CustomerAccountDeletionError
): Readonly<Record<string, string>> =>
  Match.value(failure).pipe(
    Match.tag("CustomerAccountAccessError", (access) => ({
      failure: access._tag,
      reason: access.reason,
      ...(access.cause && { failureCode: access.cause.code }),
    })),
    Match.tag("SavedCardError", (savedCards) => ({
      failure: savedCards._tag,
      reason: savedCards.code,
    })),
    Match.orElse((other) => ({ failure: other._tag }))
  );

export type CustomerAccountDeletionDependencies = {
  readonly isReviewAccount: (
    accountId: CustomerAccountId
  ) => Effect.Effect<boolean, CustomerAccountLinkError>;
  readonly markDeletionRequested: (
    accountId: CustomerAccountId,
    requestedAt: Date
  ) => Effect.Effect<void, CustomerAccountLinkError>;
  readonly pending: CustomerAccountLinkRepository["Service"]["pending"];
  readonly reserve: CustomerAccountLinkRepository["Service"]["reserve"];
  readonly deletionTarget: CustomerDotyposAdapter["Service"]["deletionTarget"];
  readonly findLink: (
    accountId: CustomerAccountId
  ) => Effect.Effect<DotyposCustomerId | null, CustomerAccountLinkError>;
  /** None means the Dotypos customer is already missing. */
  readonly expireCustomer: (
    customerId: DotyposCustomerId
  ) => Effect.Effect<Option.Option<DotyposCustomer>, DotyposCustomerError>;
  readonly destroyAvatar: (
    accountId: CustomerAccountId
  ) => Effect.Effect<
    void,
    CustomerAvatarProviderError | CustomerAvatarUnavailableError
  >;
  /**
   * Settles the held account's pending card enrollments with Nexi before
   * anything changes. One Nexi hasn't settled, or Nexi out of reach, fails
   * it retryably.
   */
  readonly prepareSavedCardsDeletion: Effect.Effect<
    void,
    SavedCardError,
    HeldCustomerAccount
  >;
  /**
   * Deactivates the held account's saved cards at Nexi. A contract Nexi
   * still lists afterwards fails it retryably.
   */
  readonly deactivateSavedCards: Effect.Effect<
    void,
    SavedCardError,
    HeldCustomerAccount
  >;
  readonly deleteInvitations: (
    accountId: CustomerAccountId,
    dotyposCustomerId: DotyposCustomerId | null
  ) => Effect.Effect<void, ReservationInviteeStorageError, HeldCustomerAccount>;
  readonly tombstone: (
    accountId: CustomerAccountId,
    deletedAt: Temporal.Instant
  ) => Effect.Effect<void, CustomerAccountLinkError>;
  readonly withActiveAccount: CustomerAccountSections["Service"]["withActiveAccount"];
  /** Schedules deletion of the account's PostHog person; never fails. */
  readonly anonymiseAnalyticsPerson: (
    accountId: CustomerAccountId
  ) => Effect.Effect<void>;
};

/**
 * Provider-first account deletion. Persisting the durable marker must survive
 * a later retryable provider failure, so the marker is written in its own
 * transaction inside the account's section, never in the same transaction as
 * the provider call. The section only requires the account to exist, so a
 * retry runs with the marker already set; an account that is gone fails
 * `unauthenticated` before anything changes, and a lock that can't be taken
 * fails `unavailable`, both retryable to the caller. A review account is
 * refused before anything changes; its marker never goes away, so the check
 * needs no lock.
 * Once the account is tombstoned, the deletion of its PostHog person is
 * requested; that request never fails the deletion.
 */
export const expireLinkedDotyposProfile = (
  dependencies: CustomerAccountDeletionDependencies
) =>
  Effect.fn("CustomerAccountDeletion.expireLinkedDotyposProfile")(function* (
    accountId: CustomerAccountId
  ) {
    yield* Effect.gen(function* () {
      if (yield* dependencies.isReviewAccount(accountId)) {
        return yield* new ReviewAccountDeletionRefusedError();
      }
      yield* dependencies.withActiveAccount(
        accountId,
        Effect.gen(function* () {
          // A card verification Nexi hasn't settled could still create a
          // saved card, so deletion waits for it before marking anything.
          yield* dependencies.prepareSavedCardsDeletion;
          yield* dependencies.markDeletionRequested(accountId, new Date());

          const linkedCustomerId = yield* dependencies.findLink(accountId);
          let expirationTarget = linkedCustomerId;
          if (!linkedCustomerId) {
            const intent = yield* dependencies.pending(accountId);
            if (intent) {
              const { email } = yield* HeldCustomerAccount;
              const target = yield* dependencies.deletionTarget(email, intent);
              if (
                !intent.customerId &&
                !(yield* dependencies.reserve(accountId, {
                  id: intent.id,
                  customerId: target.customerId,
                }))
              ) {
                return yield* customerAccountUnavailable("account-link.claim");
              }
              if (target.active) expirationTarget = target.customerId;
            }
          }
          if (expirationTarget) {
            yield* dependencies.expireCustomer(expirationTarget).pipe(
              Effect.tap(
                Option.match({
                  onNone: () =>
                    Effect.logWarning(
                      "Customer account deletion: Dotypos profile already missing.",
                      { code: "dotypos.customer-expiration.missing" }
                    ),
                  onSome: () => Effect.void,
                })
              )
            );
          }

          // Saved cards are Nexi contracts: deactivate them while the
          // account can still be retried, before the tombstone.
          yield* dependencies.deactivateSavedCards;

          // The media asset goes before identity removal: an uncertain
          // provider outcome fails retryably so deletion stays retryable,
          // and a missing asset is idempotent success.
          yield* dependencies.destroyAvatar(accountId);
          yield* dependencies.deleteInvitations(accountId, linkedCustomerId);

          // The tombstone goes last, once nothing retryable remains, and
          // before Better Auth removes the identity rows, so reservations
          // the account authored keep their author.
          yield* dependencies.tombstone(accountId, Temporal.Now.instant());
        }),
        { recheck: "present" }
      );
    }).pipe(
      Effect.tapError((failure) =>
        failure._tag === "ReviewAccountDeletionRefusedError"
          ? Effect.void
          : Effect.logWarning(
              "Customer account deletion did not complete; deletion stays retryable.",
              {
                code: "account.deletion.retryable",
                ...retryableDeletionLogFields(failure),
              }
            )
      )
    );

    // Only a tombstoned account loses its PostHog person. The deletion runs
    // after the response and never fails, so it can't undo the tombstone by
    // keeping Better Auth from removing the identity rows.
    // Its cause stays out of the log, which must carry no identifiers.
    yield* Effect.suspend(() =>
      dependencies.anonymiseAnalyticsPerson(accountId)
    ).pipe(
      catchRecoverableCause(() =>
        Effect.logWarning(
          "Customer account deletion: PostHog person anonymisation not scheduled.",
          { code: "account.deletion.analytics-person-not-scheduled" }
        )
      )
    );
  });

interface ICustomerAccountDeletionService {
  readonly requestDeletion: (
    accountId: CustomerAccountId
  ) => Effect.Effect<void, CustomerAccountDeletionError>;
}

export class CustomerAccountDeletionService extends Context.Service<
  CustomerAccountDeletionService,
  ICustomerAccountDeletionService
>()("@deskohub-workspace/account/CustomerAccountDeletionService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const links = yield* CustomerAccountLinkRepository;
      const accounts = yield* CustomerAccountRepository;
      const dotypos = yield* CustomerDotyposAdapter;
      const avatars = yield* CustomerAvatarAssets;
      const reviewAccounts = yield* ReviewAccounts;
      const analyticsPersons = yield* AnalyticsPersonAnonymisation;
      const sections = yield* CustomerAccountSections;
      const invitees = yield* ReservationInvitees;
      const savedCards = yield* SavedCardService;

      const requestDeletion = expireLinkedDotyposProfile({
        isReviewAccount: reviewAccounts.isReviewAccount,
        markDeletionRequested: links.markDeletionRequested,
        findLink: links.find,
        pending: links.pending,
        reserve: links.reserve,
        deletionTarget: dotypos.deletionTarget,
        expireCustomer: dotypos.expireCustomer,
        prepareSavedCardsDeletion: savedCards.prepareDeletion,
        deactivateSavedCards: savedCards.deactivateAllForDeletion,
        destroyAvatar: avatars.destroy,
        deleteInvitations: (accountId, dotyposCustomerId) =>
          Effect.flatMap(HeldCustomerAccount, ({ email }) =>
            invitees.deleteForAccount({ accountId, dotyposCustomerId, email })
          ),
        tombstone: accounts.tombstone,
        withActiveAccount: sections.withActiveAccount,
        anonymiseAnalyticsPerson: analyticsPersons.anonymiseDeletedAccount,
      });

      return { requestDeletion } satisfies ICustomerAccountDeletionService;
    })
  );
}
