import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type {
  AnalyticsConsentDecision,
  AnalyticsConsentDecisionSource,
  AnalyticsConsentMirrorSource,
} from "@deskohub/workspace-domain/features/legal/analytics-consent-decision";
import { currentPreciseInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { asc, desc, eq } from "drizzle-orm";
import { Context, Data, Effect, Layer, Option } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../../db/database.service";
import { toStoredInstant } from "../../../db/instant";
import { accountAnalyticsConsentDecisions as decisions } from "../../../db/schema";
import type { DatabaseQueryError } from "../../../db/sql-constraint";
import { WorkspaceLocks } from "../../../db/workspace-locks";
import {
  type ReadLimitExceededError,
  readLimitSentinel,
  requireWithinReadLimit,
} from "../../../shared/backend/read-limit";
import { recordPersonAnonymisation } from "../../account/backend/person-anonymisation-requests.repository";
import { WorkspaceFeatureFlagSourcesLoader } from "../../feature-flags/backend/workspace-feature-flag.service";
import { publishedPrivacyNoticeVersion } from "./published-privacy-notice";

/** The analytics consent ledger could not be read or written. */
export class AnalyticsConsentUnavailable extends Data.TaggedError(
  "AnalyticsConsentUnavailable"
)<{ readonly cause: unknown }> {}

type AnalyticsConsentDecisionInput = {
  readonly accountId: CustomerAccountId;
  readonly decision: AnalyticsConsentDecision;
  /** The locale of the privacy notice the account was shown. */
  readonly locale: Locale;
};

/** A decision the account makes now, such as a banner save while signed in. */
export type AnalyticsConsentDecisionRecord = AnalyticsConsentDecisionInput & {
  readonly source: Exclude<
    AnalyticsConsentDecisionSource,
    AnalyticsConsentMirrorSource | "backfill"
  >;
};

/**
 * A decision copied from elsewhere, such as the device's banner choice,
 * dated when it was originally made.
 */
export type AnalyticsConsentMirrorRecord = AnalyticsConsentDecisionInput & {
  readonly source: AnalyticsConsentMirrorSource | "backfill";
  /**
   * When the choice was made; none when its origin holds no date, as a
   * consent cookie without a valid timestamp does.
   */
  readonly decidedAt: Option.Option<Temporal.Instant>;
};

/** A stored analytics consent decision. */
export type StoredAnalyticsConsentDecision = {
  readonly decision: AnalyticsConsentDecision;
  /** The privacy notice version the decision was given under. */
  readonly documentHash: string;
  readonly locale: Locale;
  readonly decidedAt: Temporal.Instant;
  readonly source: AnalyticsConsentDecisionSource;
};

export interface IAnalyticsConsentLedger {
  /** The version of the locale's privacy notice a decision made now is given under. */
  readonly privacyNoticeVersion: (locale: Locale) => Effect.Effect<string>;
  /**
   * Appends the decision, made at the current instant, against the current
   * privacy notice of the locale. Returns the instant it stored, so a copy
   * of the decision, such as the device's consent cookie, can carry it. An
   * opt-out also records, in the same transaction, that the account's PostHog
   * person is to be deleted.
   */
  readonly record: (
    input: AnalyticsConsentDecisionRecord
  ) => Effect.Effect<Temporal.Instant, AnalyticsConsentUnavailable>;
  /**
   * Appends the decision, against the current privacy notice of the locale,
   * only when it is newer than every decision the account made, so a stale
   * copy never overrides a later decision. An undated decision, and one
   * dated in the future, which no later decision could outrank, is recorded
   * at the current instant and only into an empty ledger. Reports whether it
   * appended the decision.
   */
  readonly mirror: (
    input: AnalyticsConsentMirrorRecord
  ) => Effect.Effect<boolean, AnalyticsConsentUnavailable>;
  /**
   * The account's current decision: its latest by decision time, so a later
   * grant restores a withdrawn consent. None when the account never decided.
   */
  readonly currentDecision: (
    accountId: CustomerAccountId
  ) => Effect.Effect<
    Option.Option<StoredAnalyticsConsentDecision>,
    AnalyticsConsentUnavailable
  >;
  /**
   * Every decision the account made, oldest decision first, ties in the
   * order they were recorded. Fails with `ReadLimitExceededError`,
   * returning no rows, when the account made more than `limit` decisions.
   */
  readonly listForAccount: (input: {
    readonly accountId: CustomerAccountId;
    readonly limit: number;
  }) => Effect.Effect<
    readonly StoredAnalyticsConsentDecision[],
    AnalyticsConsentUnavailable | ReadLimitExceededError
  >;
}

/** Whether the decision turns the account's analytics preference off. */
const isOptOut = ({ decision, source }: AnalyticsConsentDecisionRecord) =>
  decision === "withdraw" && source === "preference";

const unavailable = (cause: unknown) =>
  new AnalyticsConsentUnavailable({ cause });

/**
 * An account's analytics consent decisions, appended in the order they are
 * made known and never changed. The account's latest decision by its own
 * decision time is its current one; ties go to the decision recorded last.
 * Writes for one account take turns under its ledger lock.
 */
export class AnalyticsConsentLedger extends Context.Service<
  AnalyticsConsentLedger,
  IAnalyticsConsentLedger
>()("@deskohub-workspace/legal/AnalyticsConsentLedger") {
  private static withPrivacyNotice = (
    noticeVersion: (locale: Locale) => Effect.Effect<string>
  ) =>
    Layer.effect(
      this,
      Effect.gen(function* () {
        const { db, transaction } = yield* WorkspaceDatabase;
        const flagSources = yield* WorkspaceFeatureFlagSourcesLoader;
        const privacyNoticeVersion = (locale: Locale) =>
          noticeVersion(locale).pipe(
            Effect.provideService(
              WorkspaceFeatureFlagSourcesLoader,
              flagSources
            )
          );

        const storedDecision = (
          input: AnalyticsConsentDecisionInput & {
            readonly source: AnalyticsConsentDecisionSource;
          },
          documentHash: string,
          decidedAt: Temporal.Instant
        ) => ({
          accountId: input.accountId,
          decision: input.decision,
          documentHash,
          locale: input.locale,
          decidedAt,
          source: input.source,
        });

        /**
         * Runs `write` under the account's ledger lock, so writes for one
         * account take turns. The instant is read after the lock, so a write
         * that waited is never dated before the one it waited for.
         */
        const underLedgerLock = <A>(
          accountId: CustomerAccountId,
          write: (
            now: Temporal.Instant
          ) => Effect.Effect<A, DatabaseQueryError, WorkspaceTransaction>
        ) =>
          transaction(
            Effect.gen(function* () {
              yield* WorkspaceLocks.analyticsConsentLedger(accountId);
              return yield* write(yield* currentPreciseInstant);
            })
          );

        const append = Effect.fnUntraced(function* (
          decision: ReturnType<typeof storedDecision>
        ) {
          const { db } = yield* WorkspaceTransaction;
          yield* db.insert(decisions).values(decision);
        });

        /** When the account's latest decision was made, if it made one. */
        const latestDecisionTime = Effect.fnUntraced(function* (
          accountId: CustomerAccountId
        ) {
          const { db } = yield* WorkspaceTransaction;
          const [latest] = yield* db
            .select({ decidedAt: decisions.decidedAt })
            .from(decisions)
            .where(eq(decisions.accountId, accountId))
            .orderBy(desc(decisions.decidedAt))
            .limit(1);
          return Option.fromNullishOr(latest?.decidedAt);
        });

        /** The account's decisions, oldest first, up to `limit` rows. */
        const listDecisions = Effect.fn("AnalyticsConsentLedger.listDecisions")(
          function* (accountId: CustomerAccountId, limit: number) {
            return yield* db
              .select({
                decision: decisions.decision,
                documentHash: decisions.documentHash,
                locale: decisions.locale,
                decidedAt: decisions.decidedAt,
                source: decisions.source,
              })
              .from(decisions)
              .where(eq(decisions.accountId, accountId))
              .orderBy(
                asc(decisions.decidedAt),
                asc(decisions.createdAt),
                asc(decisions.id)
              )
              .limit(readLimitSentinel(limit));
          },
          Effect.mapError(unavailable)
        );

        return {
          privacyNoticeVersion,
          // Both writes read the notice's version before they take the lock.
          record: Effect.fn("AnalyticsConsentLedger.record")(function* (input) {
            const documentHash = yield* privacyNoticeVersion(input.locale);
            return yield* underLedgerLock(
              input.accountId,
              Effect.fnUntraced(function* (now) {
                const decidedAt = toStoredInstant(now);
                yield* append(storedDecision(input, documentHash, decidedAt));
                if (isOptOut(input)) {
                  yield* recordPersonAnonymisation(input.accountId, decidedAt);
                }
                return decidedAt;
              })
            );
          }, Effect.mapError(unavailable)),
          mirror: Effect.fn("AnalyticsConsentLedger.mirror")(function* (input) {
            const documentHash = yield* privacyNoticeVersion(input.locale);
            return yield* underLedgerLock(
              input.accountId,
              Effect.fnUntraced(function* (now) {
                const latest = yield* latestDecisionTime(input.accountId);
                // A future date would outrank every later decision, and
                // dating it now would let each replay of the same copy
                // outrank them again, so it counts as undated.
                // A date is checked against now as given, then compared as
                // the database stores it, so a stored decision and a copy of
                // its own instant compare equal.
                const decidedAt = Option.match(
                  Option.map(
                    Option.filter(
                      input.decidedAt,
                      (instant) => Temporal.Instant.compare(instant, now) <= 0
                    ),
                    toStoredInstant
                  ),
                  {
                    // An undated decision seeds only an empty ledger.
                    onNone: () =>
                      Option.isNone(latest) ? Option.some(now) : Option.none(),
                    onSome: (dated) =>
                      // Only a decision newer than every recorded one is taken.
                      !Option.exists(
                        latest,
                        (made) => Temporal.Instant.compare(dated, made) <= 0
                      )
                        ? Option.some(dated)
                        : Option.none(),
                  }
                );
                if (Option.isNone(decidedAt)) return false;
                yield* append(
                  storedDecision(input, documentHash, decidedAt.value)
                );
                return true;
              })
            );
          }, Effect.mapError(unavailable)),
          currentDecision: Effect.fn("AnalyticsConsentLedger.currentDecision")(
            function* (accountId) {
              const [current] = yield* db
                .select({
                  decision: decisions.decision,
                  documentHash: decisions.documentHash,
                  locale: decisions.locale,
                  decidedAt: decisions.decidedAt,
                  source: decisions.source,
                })
                .from(decisions)
                .where(eq(decisions.accountId, accountId))
                .orderBy(
                  desc(decisions.decidedAt),
                  desc(decisions.createdAt),
                  desc(decisions.id)
                )
                .limit(1);
              return Option.fromNullishOr(current);
            },
            Effect.mapError(unavailable)
          ),
          listForAccount: Effect.fn("AnalyticsConsentLedger.listForAccount")(
            function* ({ accountId, limit }) {
              const rows = yield* listDecisions(accountId, limit);
              return yield* requireWithinReadLimit(rows, limit);
            }
          ),
        } satisfies IAnalyticsConsentLedger;
      })
    );

  /** The ledger for notice versions the caller already knows. */
  static withPrivacyDocument = (documentHash: (locale: Locale) => string) =>
    this.withPrivacyNotice((locale) => Effect.sync(() => documentHash(locale)));

  /**
   * The ledger for the privacy notice each locale's page shows. The runtime
   * supplies the feature-flag sources its release gate reads.
   */
  static Default = this.withPrivacyNotice(publishedPrivacyNoticeVersion);

  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
