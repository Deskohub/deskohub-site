import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { MarketingConsentGrantSource } from "@deskohub/workspace-domain/features/legal/marketing-consent-grant-source";
import type { MarketingConsentStatus } from "@deskohub/workspace-domain/features/legal/marketing-consent-status";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  currentInstant,
  currentPreciseInstant,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  asc,
  eq,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { type AnyPgColumn, alias } from "drizzle-orm/pg-core";
import { Context, Data, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { qualifiedColumn } from "../../../db/qualified-column";
import {
  customerMarketingConsents,
  customerReplacedMarketingConsents,
} from "../../../db/schema";
import {
  type ReadLimitExceededError,
  readLimitSentinel,
  requireWithinReadLimit,
} from "../../../shared/backend/read-limit";

/** The marketing consent ledger could not be read or written. */
export class MarketingConsentUnavailable extends Data.TaggedError(
  "MarketingConsentUnavailable"
)<{ readonly cause: unknown }> {}

/**
 * A customer's marketing consent choice. An initial grant, such as a checked
 * reservation-form box, never overwrites a recorded consent or withdrawal. An
 * explicit grant, from account settings or the signed email link, renews the
 * consent and reactivates a withdrawn one, unless the withdrawal is newer.
 */
type MarketingConsentChoice =
  | {
      readonly choice: "grant";
      readonly mode: "initial" | "explicit";
      readonly channel: MarketingConsentGrantSource;
    }
  | { readonly choice: "withdraw" };

export type MarketingConsentRecord = {
  readonly customerId: DotyposCustomerId;
  /** The locale of the marketing document the customer was shown. */
  readonly locale: Locale;
} & MarketingConsentChoice;

/**
 * A customer's stored marketing consent: the current grant, the hash of the
 * marketing document it was given for, and its withdrawal. `grantSource` is
 * null for grants recorded before the source was stored.
 */
export interface CustomerMarketingConsent {
  readonly grantedAt: Temporal.Instant;
  readonly withdrawnAt: Temporal.Instant | null;
  readonly locale: Locale;
  readonly documentHash: string;
  readonly grantSource: MarketingConsentGrantSource | null;
}

/** A consent as it stood when a later grant replaced it. */
export interface ReplacedMarketingConsent extends CustomerMarketingConsent {
  readonly replacedAt: Temporal.Instant;
}

/**
 * How long proof of a replaced consent is kept after its withdrawal, or after
 * its replacement when the customer renewed it without withdrawing.
 */
const replacedConsentRetention = { years: 3 } as const;

export interface IMarketingConsentLedger {
  /**
   * Records the choice for the supplied document hash at the current instant.
   * A withdrawal wins over any grant
   * that is not newer than it.
   */
  readonly record: (
    input: MarketingConsentRecord & { readonly documentHash: string }
  ) => Effect.Effect<void, MarketingConsentUnavailable>;
  readonly status: (
    customerId: DotyposCustomerId
  ) => Effect.Effect<MarketingConsentStatus, MarketingConsentUnavailable>;
  /**
   * The customer's stored consent, or null when the customer never gave one.
   * Reads only that customer's row.
   */
  readonly find: (
    customerId: DotyposCustomerId
  ) => Effect.Effect<
    CustomerMarketingConsent | null,
    MarketingConsentUnavailable
  >;
  /**
   * The customer's earlier consents that later grants replaced, oldest first.
   * A replaced refusal is not a consent and is left out. More rows than
   * `limit` fail the read.
   */
  readonly listReplaced: (input: {
    readonly customerId: DotyposCustomerId;
    readonly limit: number;
  }) => Effect.Effect<
    readonly ReplacedMarketingConsent[],
    MarketingConsentUnavailable | ReadLimitExceededError
  >;
  /**
   * Deletes the replaced consents whose retention has ended and reports how
   * many. Current consents are never deleted.
   */
  readonly deleteExpiredReplaced: Effect.Effect<
    number,
    MarketingConsentUnavailable
  >;
  /**
   * Withdraws an active consent and reports whether it did. A withdrawn or
   * missing consent stays as it is, so repeating the request changes nothing.
   */
  readonly withdrawActive: (
    customerId: DotyposCustomerId
  ) => Effect.Effect<boolean, MarketingConsentUnavailable>;
}

/** A stored consent's state. A consent is active until it is withdrawn. */
const storedConsentState = (withdrawnAt: AnyPgColumn) =>
  sql<
    Exclude<MarketingConsentStatus, "absent">
  >`case when ${qualifiedColumn(withdrawnAt)} is null then 'active' else 'withdrawn' end`;

const consentOfCustomerAlias = "consent_of_customer";
const consentOfCustomer = alias(
  customerMarketingConsents,
  consentOfCustomerAlias
);

/**
 * The current marketing consent state of the customer whose Dotypos ID the
 * column holds, for a query over many customers. It is the one definition of
 * an active consent: campaign audiences, delivery and administration select
 * and filter by it inside their own queries. A query over the consent table
 * may pass its own key.
 */
export const marketingConsentState = (
  customerId: AnyPgColumn<{ data: DotyposCustomerId }>
): SQL<MarketingConsentStatus> =>
  sql<MarketingConsentStatus>`coalesce((
    select ${storedConsentState(consentOfCustomer.withdrawnAt)}
    from ${customerMarketingConsents} as ${sql.identifier(consentOfCustomerAlias)}
    where ${qualifiedColumn(consentOfCustomer.dotyposCustomerId)} = ${qualifiedColumn(customerId)}
  ), 'absent')`;

const unavailable = (cause: unknown) =>
  new MarketingConsentUnavailable({ cause });

/**
 * A customer's marketing consent: one row per Dotypos customer, holding the
 * version of the marketing document the current grant was given for, when and
 * where it was given, and when it was withdrawn. The database copies a row a
 * new grant replaces to the replaced consents, which prove what the customer
 * had agreed to before.
 */
export class MarketingConsentLedger extends Context.Service<
  MarketingConsentLedger,
  IMarketingConsentLedger
>()("@deskohub/workspace-backend/MarketingConsentLedger") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;

      const grantInitial = (
        consent: typeof customerMarketingConsents.$inferInsert
      ) =>
        db
          .insert(customerMarketingConsents)
          .values(consent)
          .onConflictDoNothing();

      const grant = (consent: typeof customerMarketingConsents.$inferInsert) =>
        db
          .insert(customerMarketingConsents)
          .values(consent)
          .onConflictDoUpdate({
            target: customerMarketingConsents.dotyposCustomerId,
            set: {
              documentHash: consent.documentHash,
              locale: consent.locale,
              grantedAt: consent.grantedAt,
              withdrawnAt: null,
              grantSource: consent.grantSource,
            },
            // A withdrawal wins over a grant that is not newer than it, so a
            // delayed grant cannot undo the customer's latest withdrawal.
            setWhere: or(
              isNull(customerMarketingConsents.withdrawnAt),
              lt(
                customerMarketingConsents.withdrawnAt,
                sql.param(
                  consent.grantedAt,
                  customerMarketingConsents.grantedAt
                )
              )
            ),
          });

      const withdraw = (
        consent: Omit<
          typeof customerMarketingConsents.$inferInsert,
          "grantSource" | "withdrawnAt"
        >
      ) =>
        db
          .insert(customerMarketingConsents)
          .values({ ...consent, withdrawnAt: consent.grantedAt })
          .onConflictDoUpdate({
            target: customerMarketingConsents.dotyposCustomerId,
            set: {
              withdrawnAt: sql`greatest(
                ${customerMarketingConsents.grantedAt},
                coalesce(
                  ${customerMarketingConsents.withdrawnAt},
                  ${customerMarketingConsents.grantedAt}
                ),
                ${sql.param(consent.grantedAt, customerMarketingConsents.grantedAt)}
              )`,
            },
          });

      return {
        record: Effect.fn("MarketingConsentLedger.record")(function* (input) {
          // The instant is read once, before the statement, so waiting on
          // a concurrent write cannot make a grant look newer than it was.
          const consent = {
            dotyposCustomerId: input.customerId,
            documentHash: input.documentHash,
            locale: input.locale,
            grantedAt: yield* currentPreciseInstant,
          };
          if (input.choice === "withdraw") {
            yield* withdraw(consent);
          } else if (input.mode === "initial") {
            yield* grantInitial({ ...consent, grantSource: input.channel });
          } else {
            yield* grant({ ...consent, grantSource: input.channel });
          }
        }, Effect.mapError(unavailable)),
        status: Effect.fn("MarketingConsentLedger.status")(function* (
          customerId
        ) {
          const [consent] = yield* db
            .select({
              state: storedConsentState(customerMarketingConsents.withdrawnAt),
            })
            .from(customerMarketingConsents)
            .where(eq(customerMarketingConsents.dotyposCustomerId, customerId))
            .limit(1);
          return consent?.state ?? "absent";
        }, Effect.mapError(unavailable)),
        find: Effect.fn("MarketingConsentLedger.find")(function* (customerId) {
          const [consent]: readonly CustomerMarketingConsent[] = yield* db
            .select({
              grantedAt: customerMarketingConsents.grantedAt,
              withdrawnAt: customerMarketingConsents.withdrawnAt,
              locale: customerMarketingConsents.locale,
              documentHash: customerMarketingConsents.documentHash,
              grantSource: customerMarketingConsents.grantSource,
            })
            .from(customerMarketingConsents)
            .where(eq(customerMarketingConsents.dotyposCustomerId, customerId))
            .limit(1);
          return consent ?? null;
        }, Effect.mapError(unavailable)),
        listReplaced: Effect.fn("MarketingConsentLedger.listReplaced")(
          function* ({ customerId, limit }) {
            const rows: readonly ReplacedMarketingConsent[] = yield* db
              .select({
                grantedAt: customerReplacedMarketingConsents.grantedAt,
                withdrawnAt: customerReplacedMarketingConsents.withdrawnAt,
                locale: customerReplacedMarketingConsents.locale,
                documentHash: customerReplacedMarketingConsents.documentHash,
                grantSource: customerReplacedMarketingConsents.grantSource,
                replacedAt: customerReplacedMarketingConsents.replacedAt,
              })
              .from(customerReplacedMarketingConsents)
              .where(
                and(
                  eq(
                    customerReplacedMarketingConsents.dotyposCustomerId,
                    customerId
                  ),
                  // A first choice that was a refusal has no grant source and
                  // equal times. It never was a consent.
                  or(
                    isNotNull(customerReplacedMarketingConsents.grantSource),
                    sql`${customerReplacedMarketingConsents.withdrawnAt} is distinct from ${customerReplacedMarketingConsents.grantedAt}`
                  )
                )
              )
              .orderBy(
                asc(customerReplacedMarketingConsents.replacedAt),
                asc(customerReplacedMarketingConsents.id)
              )
              .limit(readLimitSentinel(limit))
              .pipe(Effect.mapError(unavailable));
            return yield* requireWithinReadLimit(rows, limit);
          }
        ),
        deleteExpiredReplaced: Effect.gen(function* () {
          const now = yield* currentInstant;
          const keptSince = now
            .toZonedDateTimeISO(workspaceSiteConstants.location.timeZone)
            .subtract(replacedConsentRetention)
            .toInstant();
          const deleted = yield* db
            .delete(customerReplacedMarketingConsents)
            .where(
              lte(
                sql`coalesce(${customerReplacedMarketingConsents.withdrawnAt}, ${customerReplacedMarketingConsents.replacedAt})`,
                sql.param(
                  keptSince,
                  customerReplacedMarketingConsents.replacedAt
                )
              )
            )
            .returning({ id: customerReplacedMarketingConsents.id });
          return deleted.length;
        }).pipe(
          Effect.mapError(unavailable),
          Effect.withSpan("MarketingConsentLedger.deleteExpiredReplaced")
        ),
        withdrawActive: Effect.fn("MarketingConsentLedger.withdrawActive")(
          function* (customerId) {
            // One-click unsubscribe has always recorded the millisecond.
            const withdrawnAt = yield* currentInstant;
            const withdrawn = yield* db
              .update(customerMarketingConsents)
              .set({ withdrawnAt })
              .where(
                and(
                  eq(customerMarketingConsents.dotyposCustomerId, customerId),
                  eq(
                    storedConsentState(customerMarketingConsents.withdrawnAt),
                    "active"
                  )
                )
              )
              .returning({
                dotyposCustomerId: customerMarketingConsents.dotyposCustomerId,
              });
            return withdrawn.length > 0;
          },
          Effect.mapError(unavailable)
        ),
      } satisfies IMarketingConsentLedger;
    })
  );
}
