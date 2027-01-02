import type {
  DotyposCustomerId,
  DotyposReservationId,
} from "@deskohub/dotypos";
import type {
  AdministrationReservationStatusFilter,
  ReservationPayment,
  ReservationProductFilterType,
} from "@deskohub/workspace-admin-api";
import type { WorkspaceCoworkProductTier } from "@deskohub/workspace-domain/features/checkout/product-catalog";
import type { AudienceDateFacts } from "@deskohub/workspace-domain/features/email-campaigns/audience-filter";
import type { CampaignPurpose } from "@deskohub/workspace-domain/features/email-campaigns/campaign-content";
import { campaignDeliveryBatchReplayWindow } from "@deskohub/workspace-domain/features/email-campaigns/campaign-delivery-batches";
import type { CampaignId } from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import type { DatePeriodBounds } from "@deskohub/workspace-domain/features/email-campaigns/date-period";
import type { StoredWorkspaceReservationDetails } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { temporalInstantToDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  count,
  eq,
  inArray,
  isNotNull,
  max,
  min,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { union } from "drizzle-orm/pg-core";
import { Context, Duration, Effect, Layer } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
  workspaceStatementConcurrency,
} from "../../../db/database.service";
import { equalsAny } from "../../../db/equals-any";
import {
  customerAccounts,
  customerMarketingConsents,
  emailCampaignAutomationVersions,
  emailCampaignDeliveryBatches,
  emailCampaignRecipients,
  emailCampaignSends,
  emailCampaigns,
  workspaceReservations,
} from "../../../db/schema";
import { authUser } from "../../../db/schema/auth";
import {
  bookedReservationConditionAt,
  type ReservationStatusRead,
  reservationStatusCondition,
  undatedStatusChangeAt,
} from "../../administration/reservation-status-condition";
import { marketingConsentState } from "../../legal/backend/marketing-consent-ledger";
import { loadEarlySetupDetails } from "../../reservation/backend/early-setup-details";
import { sendAutomationVersion, sendPurpose } from "./campaign-send-selection";
import { reservationPaymentCondition } from "./reservation-payment-condition";
import { reservationProductCondition } from "./reservation-product-condition";
import { loadCoworkTiers } from "./reservation-stay";

/** What Workspace stores about one customer it knows. */
export type CampaignCandidateFacts = {
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly hasAccount: boolean;
  readonly accountLocale: string | null;
  readonly latestReservationLocale: string | null;
  readonly latestReservationAt: Temporal.Instant | null;
  readonly consentLocale: string | null;
  readonly hasActiveMarketingConsent: boolean;
};

/**
 * Which Workspace reservations a reservation count includes. Each field adds
 * one SQL condition in {@link reservationSelection}; a new reservation
 * property filter slots in the same way.
 */
export type CampaignReservationSelection = {
  /** Admin status group; without one, only booked reservations count. */
  readonly status?: AdministrationReservationStatusFilter;
  /** Booking (confirmation) instant bounds. */
  readonly booked?: DatePeriodBounds;
  /**
   * Reservations as they stood then: those existing by then, in the status
   * the stored transition timestamps give them then. Without a status, a
   * reservation counts as booked from its confirmation until its
   * cancellation; with one it counts from its creation. Without an
   * instant, as they stand now.
   */
  readonly asOf?: Temporal.Instant;
  /** Limits the count to these Dotypos reservations (visit-date periods). */
  readonly dotyposReservationIds?: readonly DotyposReservationId[];
  /** Limits the count to one product family and its catalog properties. */
  readonly product?: ReservationProductFilterType;
  /** Limits the count to reservations paid this way. */
  readonly payment?: ReservationPayment;
  /** Limits the count to these customers' reservations. */
  readonly customers?: readonly DotyposCustomerId[];
};

/** A booked reservation's Dotypos ID and customer. */
export type CampaignBookedReservation = {
  readonly dotyposReservationId: DotyposReservationId;
  readonly dotyposCustomerId: DotyposCustomerId;
};

/**
 * A customer's one-off campaign emails as a Send's one-off campaign gap
 * reads them.
 */
export type OneOffCampaignEmails = {
  /**
   * When the latest one they received was dispatched, if any. A pending one
   * whose delivery batch was requested longer than the batch replay window
   * ago counts as received at its request: no replay can settle it any
   * more, and it may have reached them.
   */
  readonly latestReceivedAt: Temporal.Instant | null;
  /**
   * Whether one is still pending while its campaign is sending, or its
   * delivery batch is requested within the replay window: it may reach
   * them any moment.
   */
  readonly inFlight: boolean;
};

/**
 * Recipient statuses that mean Resend accepted the email for the customer.
 * `unconfirmed` counts too: the email may well have gone out.
 */
const receivedCampaignEmailStatuses = [
  "sent",
  "delivered",
  "complained",
  "unconfirmed",
] as const;

/** A one-off campaign email the customer received. */
const oneOffEmailReceived = inArray(emailCampaignRecipients.status, [
  ...receivedCampaignEmailStatuses,
]);

/**
 * When a campaign email was dispatched: its batch's first request, or its
 * status change when a webhook settled it without a batch in its current
 * attempt.
 */
const campaignEmailDispatchedAt = sql`coalesce(${emailCampaignDeliveryBatches.requestedAt}, ${emailCampaignRecipients.statusUpdatedAt})`;

/** A pending one-off email: not yet received, though maybe on its way. */
const oneOffEmailPending = eq(emailCampaignRecipients.status, "pending");

/**
 * A pending one-off email whose delivery batch is requested: the provider
 * may be mailing it.
 */
const oneOffEmailRequested = and(
  oneOffEmailPending,
  eq(emailCampaignDeliveryBatches.status, "requested")
);

/**
 * A one-off email that counts as received at `now`: Resend accepted it, or
 * its batch was requested longer than the replay window ago. Such a batch
 * stays requested only when its campaign was abandoned mid-delivery, and
 * it may have reached the customer.
 */
const oneOffEmailReceivedAt = (now: Temporal.Instant) =>
  or(
    oneOffEmailReceived,
    and(
      oneOffEmailRequested,
      sql`${emailCampaignDeliveryBatches.requestedAt} < ${temporalInstantToDate(
        now.subtract({
          milliseconds: Duration.toMillis(campaignDeliveryBatchReplayWindow),
        })
      )}`
    )
  );

/**
 * When a one-off email was, or is assumed to be, dispatched. A pending one
 * of a sending campaign that no requested batch carries yet is assumed to
 * go out at `now`: its status change says nothing about a request.
 */
const oneOffEmailDispatchedAt = (now: Temporal.Instant) =>
  sql`case when ${oneOffEmailPending} and ${emailCampaignDeliveryBatches.status} is distinct from 'requested' then ${temporalInstantToDate(now)} else ${campaignEmailDispatchedAt} end`;

/** Only verified logins may receive campaigns. */
const verifiedLogin = eq(authUser.emailVerified, true);

/** The linked customer of an account, where the query keeps linked accounts only. */
const accountCustomerId = sql<DotyposCustomerId>`${customerAccounts.dotyposCustomerId}`;

/** A customer column among the customers, when the query is limited to some. */
const ofCustomers = (
  column: SQLWrapper,
  customers: readonly DotyposCustomerId[] | undefined
): SQL | undefined => customers && inArray(column, [...customers]);

/** An instant column or expression within the bounds; open bounds add nothing. */
const withinBounds = (
  instant: SQLWrapper,
  bounds: DatePeriodBounds
): SQL | undefined =>
  and(
    bounds.startsAtOrAfter &&
      sql`${instant} >= ${temporalInstantToDate(bounds.startsAtOrAfter)}`,
    bounds.startsBefore &&
      sql`${instant} < ${temporalInstantToDate(bounds.startsBefore)}`,
    bounds.startsAtOrBefore &&
      sql`${instant} <= ${temporalInstantToDate(bounds.startsAtOrBefore)}`
  );

/**
 * Whether a legacy account, created at an unknown time before records began,
 * counts as created in the bounds (D37): it does when they have no start, or
 * when they end before records began, and never when they hold any later
 * time. Its stored creation time is when records began for it.
 */
const legacyCreationWithin = (
  recordsBegan: SQLWrapper,
  bounds: DatePeriodBounds
): SQL => {
  if (bounds.startsAtOrAfter === undefined) return sql`true`;
  if (bounds.startsBefore) {
    return sql`${temporalInstantToDate(bounds.startsBefore)} <= ${recordsBegan}`;
  }
  if (bounds.startsAtOrBefore) {
    return sql`${temporalInstantToDate(bounds.startsAtOrBefore)} < ${recordsBegan}`;
  }
  return sql`false`;
};

const reservationSelection = ({
  status,
  booked,
  asOf,
  dotyposReservationIds,
  product,
  payment,
  customers,
}: CampaignReservationSelection): SQL | undefined =>
  and(
    ofCustomers(workspaceReservations.dotyposCustomerId, customers),
    product && reservationProductCondition(product),
    payment && reservationPaymentCondition(payment),
    status
      ? reservationStatusCondition(status, asOf)
      : bookedReservationConditionAt(asOf),
    booked &&
      withinBounds(workspaceReservations.reservationConfirmedAt, booked),
    status &&
      asOf &&
      sql`${workspaceReservations.createdAt} <= ${temporalInstantToDate(asOf)}`,
    // One array parameter: a stay count at any time can list every visit.
    dotyposReservationIds &&
      equalsAny(
        workspaceReservations.dotyposReservationId,
        dotyposReservationIds
      )
  );

/** Only customers with a linked account and a verified login. */
const linkedVerifiedAccount = and(
  verifiedLogin,
  isNotNull(customerAccounts.dotyposCustomerId)
);

/**
 * The ids of the customers a campaign of the purpose considers, in id
 * order: everyone with a reservation, a linked account with a verified
 * login, or a marketing consent row; for a marketing campaign only those
 * whose consent is active. With `ids`, only those of them. The one rule for
 * one-off and automated campaigns. It runs on the caller's database or
 * transaction, so a schedule fire reads its pool in the transaction that
 * creates the fire.
 */
export const listCampaignCandidateIds = Effect.fn("listCampaignCandidateIds")(
  function* (
    db: Pick<WorkspaceDatabaseClient, "select">,
    purpose: CampaignPurpose,
    ids?: readonly DotyposCustomerId[]
  ) {
    const consents = db
      .select({
        dotyposCustomerId: customerMarketingConsents.dotyposCustomerId,
      })
      .from(customerMarketingConsents)
      .where(
        and(
          purpose === "marketing"
            ? eq(
                marketingConsentState(
                  customerMarketingConsents.dotyposCustomerId
                ),
                "active"
              )
            : undefined,
          ofCustomers(customerMarketingConsents.dotyposCustomerId, ids)
        )
      );
    const rows = yield* purpose === "marketing"
      ? consents
      : union(
          db
            .select({
              dotyposCustomerId: workspaceReservations.dotyposCustomerId,
            })
            .from(workspaceReservations)
            .where(ofCustomers(workspaceReservations.dotyposCustomerId, ids)),
          db
            .select({
              dotyposCustomerId: accountCustomerId.as("dotypos_customer_id"),
            })
            .from(customerAccounts)
            .innerJoin(authUser, eq(authUser.id, customerAccounts.id))
            .where(
              and(
                linkedVerifiedAccount,
                ofCustomers(customerAccounts.dotyposCustomerId, ids)
              )
            ),
          consents
        );
    return rows.map(({ dotyposCustomerId }) => dotyposCustomerId).sort();
  }
);

export interface ICampaignCandidateRepository {
  /**
   * The customers `listCampaignCandidateIds` lists, in its order, with the
   * facts an audience reads of each.
   */
  readonly listCandidates: (input: {
    readonly purpose: CampaignPurpose;
    readonly ids?: readonly DotyposCustomerId[];
  }) => Effect.Effect<
    readonly CampaignCandidateFacts[],
    EffectDrizzleQueryError
  >;
  /**
   * Reservations per customer among those the selection includes. Customers
   * without any are absent. Booking-date bounds apply to the confirmation
   * instant, so reservations that never confirmed fall outside every
   * booking-date period.
   */
  readonly countReservations: (
    selection: CampaignReservationSelection
  ) => Effect.Effect<
    ReadonlyMap<DotyposCustomerId, number>,
    EffectDrizzleQueryError
  >;
  /**
   * Campaign emails Resend accepted per customer, dated by the first request
   * of the batch that carried them. Customers without any are absent.
   */
  readonly countReceivedCampaignEmails: (query: {
    /**
     * Without a purpose every campaign counts. An automated send counts under
     * the purpose its version pinned.
     */
    readonly purpose?: CampaignPurpose;
    /** Only this campaign's emails count. */
    readonly campaignId?: CampaignId;
    readonly dispatched: DatePeriodBounds;
    readonly customers?: readonly DotyposCustomerId[];
  }) => Effect.Effect<
    ReadonlyMap<DotyposCustomerId, number>,
    EffectDrizzleQueryError
  >;
  /**
   * Each customer's one-off campaign emails, of either purpose, for a Send's
   * one-off campaign gap: when the latest one they received was dispatched,
   * dated as `countReceivedCampaignEmails` dates them, and whether one is
   * still in flight at `now`. Customers with neither are absent.
   */
  readonly latestOneOffCampaignEmails: (query: {
    readonly customers: readonly DotyposCustomerId[];
    readonly now: Temporal.Instant;
  }) => Effect.Effect<
    ReadonlyMap<DotyposCustomerId, OneOffCampaignEmails>,
    EffectDrizzleQueryError
  >;
  /**
   * When each customer's one-off campaign emails, received or in flight at
   * `now`, were dispatched at or after `since`, in ascending order, for a
   * dry run. It projects an in-flight email as dispatched: at its batch's
   * request, or at `now` while no requested batch carries it yet. Live, a
   * run waits for such an email with short rechecks and then holds the gap
   * from the same instant, so the projection differs only when that email
   * ends failed. Customers without one are absent.
   */
  readonly oneOffCampaignEmails: (query: {
    readonly customers: readonly DotyposCustomerId[];
    readonly now: Temporal.Instant;
    readonly since: Temporal.Instant;
  }) => Effect.Effect<
    ReadonlyMap<DotyposCustomerId, readonly Temporal.Instant[]>,
    EffectDrizzleQueryError
  >;
  /**
   * Customers with a linked account created by `asOf`, and those whose
   * account was created in the bounds. An account created later doesn't
   * exist yet at a replayed moment. A legacy account was created before
   * records began, so it exists at every moment and falls only in bounds
   * without a start or that end before records began.
   */
  readonly accountCreations: (query: {
    readonly created: DatePeriodBounds;
    readonly asOf: Temporal.Instant;
    readonly customers?: readonly DotyposCustomerId[];
  }) => Effect.Effect<AudienceDateFacts, EffectDrizzleQueryError>;
  /**
   * When the earliest Workspace reservation was created, if there is one. No
   * Workspace reservation starts long before it, so it bounds visit queries.
   */
  readonly earliestReservationAt: Effect.Effect<
    Temporal.Instant | null,
    EffectDrizzleQueryError
  >;
  /** The booked reservations among these Dotypos reservations, of the product and customers, and as they stood at the instant, if given. */
  readonly listBookedReservations: (
    dotyposReservationIds: readonly DotyposReservationId[],
    selection?: Pick<
      CampaignReservationSelection,
      "product" | "asOf" | "customers"
    >
  ) => Effect.Effect<
    readonly CampaignBookedReservation[],
    EffectDrizzleQueryError
  >;
  /**
   * The stored details of the early-setup meeting rooms among these Dotypos
   * reservations, by Dotypos ID: the only details that move a visit's start
   * off the start Dotypos holds.
   */
  readonly earlySetupDetails: (
    dotyposReservationIds: readonly DotyposReservationId[]
  ) => Effect.Effect<
    ReadonlyMap<DotyposReservationId, StoredWorkspaceReservationDetails>,
    EffectDrizzleQueryError
  >;
  /**
   * The stored tier of each Workspace-booked cowork reservation among these
   * Dotypos reservations, by Dotypos ID: with the booked interval, it gives
   * the visit's stay.
   */
  readonly coworkTiers: (
    dotyposReservationIds: readonly DotyposReservationId[]
  ) => Effect.Effect<
    ReadonlyMap<DotyposReservationId, WorkspaceCoworkProductTier>,
    EffectDrizzleQueryError
  >;
  /**
   * Per customer, when one of their reservations last changed in a way the
   * stored timestamps can't date for these statuses. As of an earlier
   * moment, their counts in those statuses are approximate. Customers
   * without such a change are absent. Every reservation of the customer
   * counts, whatever product or period a condition limits itself to.
   */
  readonly undatedStatusChanges: (query: {
    readonly statuses: ReadonlySet<ReservationStatusRead>;
    readonly customers: readonly DotyposCustomerId[];
  }) => Effect.Effect<
    ReadonlyMap<DotyposCustomerId, Temporal.Instant>,
    EffectDrizzleQueryError
  >;
}

export class CampaignCandidateRepository extends Context.Service<
  CampaignCandidateRepository,
  ICampaignCandidateRepository
>()("@deskohub-workspace/email-campaigns/CampaignCandidateRepository") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;

      /**
       * Customers' one-off campaign emails of either purpose that a Send's
       * one-off campaign gap counts at `now`, received or in flight, in
       * dispatch order, dispatched at or after `since` when given. The
       * delivery batch join is the recipient's current attempt in any
       * status, so a received email keeps its batch's request as its
       * dispatch; a pending one is in flight only through a requested batch
       * or its sending campaign.
       */
      const oneOffCampaignEmailRows = (query: {
        readonly customers: readonly DotyposCustomerId[];
        readonly now: Temporal.Instant;
        readonly since?: Temporal.Instant;
      }) => {
        const dispatchedAt = oneOffEmailDispatchedAt(query.now);
        return db
          .select({
            dotyposCustomerId: emailCampaignRecipients.dotyposCustomerId,
            received: sql<boolean>`${oneOffEmailReceivedAt(query.now)}`,
            dispatchedAt: dispatchedAt.mapWith(
              emailCampaignDeliveryBatches.requestedAt
            ),
          })
          .from(emailCampaignRecipients)
          .innerJoin(
            emailCampaignSends,
            eq(emailCampaignSends.id, emailCampaignRecipients.sendId)
          )
          .innerJoin(
            emailCampaigns,
            eq(emailCampaigns.id, emailCampaignSends.campaignId)
          )
          .leftJoin(
            emailCampaignDeliveryBatches,
            and(
              eq(
                emailCampaignDeliveryBatches.sendId,
                emailCampaignRecipients.sendId
              ),
              eq(
                emailCampaignDeliveryBatches.deliveryAttempt,
                emailCampaignRecipients.deliveryAttempt
              ),
              sql`${emailCampaignRecipients.dotyposCustomerId} = any(${emailCampaignDeliveryBatches.dotyposCustomerIds})`
            )
          )
          .where(
            and(
              eq(emailCampaigns.delivery, "once"),
              inArray(emailCampaignRecipients.dotyposCustomerId, [
                ...query.customers,
              ]),
              or(
                oneOffEmailReceived,
                oneOffEmailRequested,
                and(oneOffEmailPending, eq(emailCampaigns.status, "sending"))
              ),
              query.since &&
                sql`${dispatchedAt} >= ${temporalInstantToDate(query.since)}`
            )
          )
          .orderBy(dispatchedAt);
      };

      const latestReservations = (customers?: readonly DotyposCustomerId[]) =>
        db
          .select({
            dotyposCustomerId: workspaceReservations.dotyposCustomerId,
            locale: sql<string>`(array_agg(${workspaceReservations.locale} order by ${workspaceReservations.createdAt} desc))[1]`,
            createdAt: max(workspaceReservations.createdAt),
          })
          .from(workspaceReservations)
          .where(
            ofCustomers(workspaceReservations.dotyposCustomerId, customers)
          )
          .groupBy(workspaceReservations.dotyposCustomerId);

      const accounts = (customers?: readonly DotyposCustomerId[]) =>
        db
          .select({
            dotyposCustomerId: accountCustomerId,
            locale: authUser.locale,
          })
          .from(customerAccounts)
          .innerJoin(authUser, eq(authUser.id, customerAccounts.id))
          .where(
            and(
              linkedVerifiedAccount,
              ofCustomers(customerAccounts.dotyposCustomerId, customers)
            )
          );

      const consents = (customers?: readonly DotyposCustomerId[]) =>
        db
          .select({
            dotyposCustomerId: customerMarketingConsents.dotyposCustomerId,
            locale: customerMarketingConsents.locale,
            state: marketingConsentState(
              customerMarketingConsents.dotyposCustomerId
            ),
          })
          .from(customerMarketingConsents)
          .where(
            ofCustomers(customerMarketingConsents.dotyposCustomerId, customers)
          );

      return {
        listCandidates: Effect.fn("CampaignCandidateRepository.listCandidates")(
          function* ({ purpose, ids }) {
            // One at a time inside a dry run's transaction, at once elsewhere.
            const concurrency = yield* workspaceStatementConcurrency;
            const [pool, reservationRows, accountRows, consentRows] =
              yield* Effect.all(
                [
                  listCampaignCandidateIds(db, purpose, ids),
                  latestReservations(ids),
                  accounts(ids),
                  consents(ids),
                ],
                { concurrency }
              );
            const reservationsById = new Map(
              reservationRows.map((row) => [row.dotyposCustomerId, row])
            );
            const accountsById = new Map(
              accountRows.map((row) => [row.dotyposCustomerId, row])
            );
            const consentsById = new Map(
              consentRows.map((row) => [row.dotyposCustomerId, row])
            );
            return pool.map((dotyposCustomerId): CampaignCandidateFacts => {
              const reservation = reservationsById.get(dotyposCustomerId);
              const account = accountsById.get(dotyposCustomerId);
              const consent = consentsById.get(dotyposCustomerId);
              return {
                dotyposCustomerId,
                hasAccount: account !== undefined,
                accountLocale: account?.locale ?? null,
                latestReservationLocale: reservation?.locale ?? null,
                latestReservationAt: reservation?.createdAt ?? null,
                consentLocale: consent?.locale ?? null,
                hasActiveMarketingConsent: consent?.state === "active",
              };
            });
          }
        ),
        countReservations: Effect.fn(
          "CampaignCandidateRepository.countReservations"
        )(function* (selection) {
          if (selection.dotyposReservationIds?.length === 0) {
            return new Map<DotyposCustomerId, number>();
          }
          const rows = yield* db
            .select({
              dotyposCustomerId: workspaceReservations.dotyposCustomerId,
              count: count(),
            })
            .from(workspaceReservations)
            .where(reservationSelection(selection))
            .groupBy(workspaceReservations.dotyposCustomerId);
          return new Map(
            rows.map((row) => [row.dotyposCustomerId, row.count] as const)
          );
        }),
        countReceivedCampaignEmails: Effect.fn(
          "CampaignCandidateRepository.countReceivedCampaignEmails"
        )(function* ({ purpose, campaignId, dispatched, customers }) {
          // A recipient a webhook settled without a batch in its current
          // attempt is dated by its status change instead.
          const dispatchedAt = sql`coalesce(${emailCampaignDeliveryBatches.requestedAt}, ${emailCampaignRecipients.statusUpdatedAt})`;
          const rows = yield* db
            .select({
              dotyposCustomerId: emailCampaignRecipients.dotyposCustomerId,
              count: count(),
            })
            .from(emailCampaignRecipients)
            .innerJoin(
              emailCampaignSends,
              eq(emailCampaignSends.id, emailCampaignRecipients.sendId)
            )
            .innerJoin(
              emailCampaigns,
              eq(emailCampaigns.id, emailCampaignSends.campaignId)
            )
            .leftJoin(emailCampaignAutomationVersions, sendAutomationVersion)
            .leftJoin(
              emailCampaignDeliveryBatches,
              and(
                eq(
                  emailCampaignDeliveryBatches.sendId,
                  emailCampaignRecipients.sendId
                ),
                eq(
                  emailCampaignDeliveryBatches.deliveryAttempt,
                  emailCampaignRecipients.deliveryAttempt
                ),
                sql`${emailCampaignRecipients.dotyposCustomerId} = any(${emailCampaignDeliveryBatches.dotyposCustomerIds})`
              )
            )
            .where(
              and(
                inArray(emailCampaignRecipients.status, [
                  ...receivedCampaignEmailStatuses,
                ]),
                purpose && eq(sendPurpose, purpose),
                campaignId && eq(emailCampaignSends.campaignId, campaignId),
                ofCustomers(
                  emailCampaignRecipients.dotyposCustomerId,
                  customers
                ),
                withinBounds(dispatchedAt, dispatched)
              )
            )
            .groupBy(emailCampaignRecipients.dotyposCustomerId);
          return new Map(
            rows.map((row) => [row.dotyposCustomerId, row.count] as const)
          );
        }),
        latestOneOffCampaignEmails: Effect.fn(
          "CampaignCandidateRepository.latestOneOffCampaignEmails"
        )(function* ({ customers, now }) {
          const byCustomer = new Map<DotyposCustomerId, OneOffCampaignEmails>();
          if (customers.length === 0) return byCustomer;
          const rows = yield* oneOffCampaignEmailRows({ customers, now });
          for (const row of rows) {
            const emails = byCustomer.get(row.dotyposCustomerId) ?? {
              latestReceivedAt: null,
              inFlight: false,
            };
            // Rows come in dispatch order, so a later received one is the latest.
            byCustomer.set(
              row.dotyposCustomerId,
              row.received
                ? { ...emails, latestReceivedAt: row.dispatchedAt }
                : { ...emails, inFlight: true }
            );
          }
          return byCustomer;
        }),
        oneOffCampaignEmails: Effect.fn(
          "CampaignCandidateRepository.oneOffCampaignEmails"
        )(function* ({ customers, now, since }) {
          const byCustomer = new Map<DotyposCustomerId, Temporal.Instant[]>();
          if (customers.length === 0) return byCustomer;
          const rows = yield* oneOffCampaignEmailRows({
            customers,
            now,
            since,
          });
          for (const row of rows) {
            const dispatched = byCustomer.get(row.dotyposCustomerId) ?? [];
            dispatched.push(row.dispatchedAt);
            byCustomer.set(row.dotyposCustomerId, dispatched);
          }
          return byCustomer;
        }),
        accountCreations: Effect.fn(
          "CampaignCandidateRepository.accountCreations"
        )(function* ({ created, asOf, customers }) {
          const rows = yield* db
            .select({
              dotyposCustomerId: accountCustomerId,
              inPeriod: sql<boolean>`case when ${customerAccounts.legacy}
                then ${legacyCreationWithin(customerAccounts.createdAt, created)}
                else ${and(
                  sql`true`,
                  withinBounds(customerAccounts.createdAt, created)
                )} end`,
            })
            .from(customerAccounts)
            .innerJoin(authUser, eq(authUser.id, customerAccounts.id))
            .where(
              and(
                linkedVerifiedAccount,
                ofCustomers(customerAccounts.dotyposCustomerId, customers),
                // A legacy account predates every replayed moment.
                or(
                  customerAccounts.legacy,
                  sql`${customerAccounts.createdAt} <= ${temporalInstantToDate(asOf)}`
                )
              )
            );
          return {
            withValue: new Set(rows.map((row) => row.dotyposCustomerId)),
            inPeriod: new Set(
              rows.flatMap((row) =>
                row.inPeriod ? [row.dotyposCustomerId] : []
              )
            ),
          };
        }),
        earliestReservationAt: db
          .select({ createdAt: min(workspaceReservations.createdAt) })
          .from(workspaceReservations)
          .pipe(Effect.map(([row]) => row?.createdAt ?? null)),
        listBookedReservations: Effect.fn(
          "CampaignCandidateRepository.listBookedReservations"
        )(function* (dotyposReservationIds, selection) {
          if (dotyposReservationIds.length === 0) return [];
          const rows = yield* db
            .select({
              dotyposReservationId: workspaceReservations.dotyposReservationId,
              dotyposCustomerId: workspaceReservations.dotyposCustomerId,
            })
            .from(workspaceReservations)
            .where(
              reservationSelection({ ...selection, dotyposReservationIds })
            );
          return rows.flatMap(({ dotyposReservationId, dotyposCustomerId }) =>
            dotyposReservationId === null
              ? []
              : [{ dotyposReservationId, dotyposCustomerId }]
          );
        }),
        earlySetupDetails: (dotyposReservationIds) =>
          loadEarlySetupDetails(db, dotyposReservationIds),
        coworkTiers: (dotyposReservationIds) =>
          loadCoworkTiers(db, dotyposReservationIds),
        undatedStatusChanges: Effect.fn(
          "CampaignCandidateRepository.undatedStatusChanges"
        )(function* ({ statuses, customers }) {
          if (statuses.size === 0 || customers.length === 0) {
            return new Map<DotyposCustomerId, Temporal.Instant>();
          }
          const changedAt =
            sql<Temporal.Instant | null>`max(${undatedStatusChangeAt(
              statuses
            )})`.mapWith(workspaceReservations.updatedAt);
          const rows = yield* db
            .select({
              dotyposCustomerId: workspaceReservations.dotyposCustomerId,
              changedAt,
            })
            .from(workspaceReservations)
            .where(
              ofCustomers(workspaceReservations.dotyposCustomerId, customers)
            )
            .groupBy(workspaceReservations.dotyposCustomerId)
            .having(isNotNull(changedAt));
          return new Map(
            rows.flatMap(({ dotyposCustomerId, changedAt }) =>
              changedAt === null
                ? []
                : [[dotyposCustomerId, changedAt] as const]
            )
          );
        }),
      } satisfies ICampaignCandidateRepository;
    })
  );

  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
