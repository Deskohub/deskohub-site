import type { DotyposCustomerId } from "@deskohub/dotypos";
import {
  type EmailId,
  type EmailVersionId,
  emailDocumentUsesDiscounts,
} from "@deskohub/workspace-admin-api";
import type { AutomationVersionId } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-identifiers";
import type {
  CampaignId,
  CampaignSendId,
} from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  eq,
  gt,
  inArray,
  isNull,
  notExists,
  type SQL,
  sql,
} from "drizzle-orm";
import { Data, Effect, Option, Result } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
  type WorkspaceTransaction,
} from "../../../../db/database.service";
import {
  emailCampaignAutomationVersions,
  emailCampaignAutomationWorkUnits,
  emailCampaignDeliveryBatches,
  emailCampaignRecipients,
  emailCampaignSends,
} from "../../../../db/schema";
import type { DatabaseQueryError } from "../../../../db/sql-constraint";
import {
  type BatchOutcome,
  type BatchProfiles,
  type BatchRecipient,
  BatchRequest,
  type BatchRequestClaim,
  CampaignBatchDelivery,
  CampaignDeliveryIncomplete,
  type DeliveredAttempt,
  type DeliveredCampaign,
  type PersistedBatch,
  type PersonalizedBatchRequest,
  PreparedBatch,
  type RenderedCustomerEmail,
  type WithCampaignDeliveryLease,
} from "../../backend/campaign-batch-delivery.service";
import {
  getCampaignEmailVersion,
  renderAutomatedPublishedEmail,
} from "../../backend/campaign-published-email";
import type { CampaignDeliveryAttempt } from "../../backend/campaign-send-queue.service";
import { sendAutomationVersion } from "../../backend/campaign-send-selection";
import { AutomationUnitFetchFailure } from "./automation-unit-handler";

/**
 * What submitting an automated send found. `AlreadyCompleted`: an earlier
 * settlement completed the send, so nothing is left to record and its runs
 * already ended. `Submitted`: the outcome of each batch it requested, for
 * `settle`.
 */
export type AutomatedSendSubmission = Data.TaggedEnum<{
  AlreadyCompleted: Record<never, never>;
  Submitted: {
    readonly batches: readonly RequestedBatchOutcome[];
    /** The send's frozen email issued each recipient their own values. */
    readonly personalized: boolean;
  };
}>;

export const AutomatedSendSubmission =
  Data.taggedEnum<AutomatedSendSubmission>();

/** A persisted batch with what its request settled as. */
type RequestedBatchOutcome = {
  readonly batch: PersistedBatch;
  readonly outcome: BatchOutcome;
};

/** Automated sends are never retried, so they deliver their first attempt only. */
const automatedAttempt = (sendId: CampaignSendId): CampaignDeliveryAttempt => ({
  sendId,
  deliveryAttempt: 1,
});

/**
 * Each recipient's rendering, in their persisted locale, of the frozen Email
 * Library email version an automated send's batch delivers. A missing
 * version or a rendering that fails leaves the batch unrequested.
 */
export const renderFrozenEmailForBatch = Effect.fn(
  "AutomatedCampaignSend.renderFrozenEmailForBatch"
)(function* (
  db: WorkspaceDatabaseClient,
  input: {
    readonly sendId: CampaignSendId;
    readonly batch: PersistedBatch;
    readonly frozenEmailVersionId: EmailVersionId;
  }
) {
  const version = yield* getCampaignEmailVersion(
    db,
    input.frozenEmailVersionId
  );
  if (!version) {
    return yield* new CampaignDeliveryIncomplete({
      sendId: input.batch.sendId,
      deliveryAttempt: input.batch.deliveryAttempt,
    });
  }
  const recipientRows = yield* db
    .select({
      dotyposCustomerId: emailCampaignRecipients.dotyposCustomerId,
      locale: emailCampaignRecipients.locale,
    })
    .from(emailCampaignRecipients)
    .where(
      and(
        eq(emailCampaignRecipients.sendId, input.sendId),
        inArray(emailCampaignRecipients.dotyposCustomerId, [
          ...input.batch.dotyposCustomerIds,
        ])
      )
    );
  const rendered = new Map<DotyposCustomerId, RenderedCustomerEmail>();
  for (const recipient of recipientRows) {
    const content = renderAutomatedPublishedEmail({
      document: version.document,
      recipientLocale: recipient.locale,
    });
    if (Result.isFailure(content)) {
      return yield* new CampaignDeliveryIncomplete({
        sendId: input.batch.sendId,
        deliveryAttempt: input.batch.deliveryAttempt,
      });
    }
    rendered.set(recipient.dotyposCustomerId, content.success);
  }
  return rendered;
});

/**
 * The send steps of a deliver unit (§5.9) over the campaign batch protocol.
 * The unit's claim stands in for a one-off send's lease, and its own
 * transactions interleave its run moves with these steps.
 */
export const makeAutomatedCampaignSend = Effect.gen(function* () {
  const { db, transaction } = yield* WorkspaceDatabase;
  const batches = yield* CampaignBatchDelivery;

  /**
   * The deliver unit's claim stands in for a one-off send's lease: `work`
   * runs in a transaction that first locks the send row (send rows lock
   * before unit rows, §5.4) and then checks the unit still holds this claim,
   * so a unit whose claim was taken over writes nothing. Inside the commit
   * transaction it joins as a savepoint.
   */
  const unitClaimLease =
    (
      claim: BatchRequestClaim,
      sendId: CampaignSendId
    ): WithCampaignDeliveryLease =>
    (work) =>
      currentInstant.pipe(
        Effect.flatMap((now) =>
          transaction(
            db
              .select({ id: emailCampaignSends.id })
              .from(emailCampaignSends)
              .where(eq(emailCampaignSends.id, sendId))
              .for("update")
              .pipe(
                Effect.andThen(
                  db
                    .select({ id: emailCampaignAutomationWorkUnits.id })
                    .from(emailCampaignAutomationWorkUnits)
                    .where(
                      and(
                        eq(emailCampaignAutomationWorkUnits.id, claim.unitId),
                        eq(
                          emailCampaignAutomationWorkUnits.claimId,
                          claim.claimId
                        ),
                        eq(emailCampaignAutomationWorkUnits.status, "claimed"),
                        gt(emailCampaignAutomationWorkUnits.claimExpiresAt, now)
                      )
                    )
                ),
                Effect.filterOrElse(
                  (held) => held.length > 0,
                  () =>
                    Effect.logWarning(
                      "Automated send stopped: the deliver unit lost its claim"
                    ).pipe(
                      Effect.andThen(
                        Effect.fail(
                          new CampaignDeliveryIncomplete(
                            automatedAttempt(sendId)
                          )
                        )
                      )
                    )
                ),
                Effect.andThen(work)
              )
          )
        )
      );

  /**
   * The frozen Email Library email a send personalizes for each recipient:
   * one whose values issue each recipient their own discount code. Other
   * frozen emails render the same for everyone.
   */
  const personalizedPublication = (
    emailId: EmailId | null,
    versionId: EmailVersionId | null
  ) =>
    emailId === null || versionId === null
      ? Effect.undefined
      : getCampaignEmailVersion(db, versionId).pipe(
          Effect.map((version) =>
            version !== undefined &&
            version.emailId === emailId &&
            emailDocumentUsesDiscounts(version.document)
              ? { emailId, versionId }
              : undefined
          )
        );

  /**
   * The campaign email that the version of the automated send `send`
   * selects pins, if such a send exists.
   */
  const automatedCampaignOf = (
    send: SQL | undefined
  ): Effect.Effect<
    Option.Option<{
      readonly campaign: DeliveredCampaign;
      readonly frozenEmailVersionId: EmailVersionId | null;
    }>,
    DatabaseQueryError
  > =>
    db
      .select({
        id: emailCampaignSends.campaignId,
        purpose: emailCampaignAutomationVersions.purpose,
        templateKey: emailCampaignAutomationVersions.templateKey,
        content: emailCampaignAutomationVersions.content,
        emailId: emailCampaignAutomationVersions.emailId,
        frozenEmailVersionId:
          emailCampaignAutomationVersions.frozenEmailVersionId,
      })
      .from(emailCampaignSends)
      .innerJoin(emailCampaignAutomationVersions, sendAutomationVersion)
      .where(send)
      .pipe(
        Effect.flatMap(([row]) => {
          if (row === undefined) return Effect.succeedNone;
          const { emailId, frozenEmailVersionId, ...campaign } = row;
          return personalizedPublication(emailId, frozenEmailVersionId).pipe(
            Effect.map((publication) =>
              Option.some({
                campaign: {
                  ...campaign,
                  ...(publication && { publication }),
                },
                frozenEmailVersionId,
              })
            )
          );
        })
      );

  /** The automated send's first attempt with the email its version pins. */
  const deliveredAttempt = (sendId: CampaignSendId) =>
    automatedCampaignOf(eq(emailCampaignSends.id, sendId)).pipe(
      Effect.map(
        (found): DeliveredAttempt => ({
          ...automatedAttempt(sendId),
          campaign: Option.getOrThrow(found).campaign,
        })
      )
    );

  /**
   * The campaign email of an automated send its deliver unit hasn't
   * settled yet, whatever its campaign's status.
   */
  const uncompletedAutomatedCampaign = (sendId: CampaignSendId) =>
    automatedCampaignOf(
      and(
        eq(emailCampaignSends.id, sendId),
        eq(emailCampaignSends.deliveryAttempt, 1),
        isNull(emailCampaignSends.completedAt)
      )
    );

  /**
   * §5.9 step 2, in a deliver unit's commit transaction: creates the
   * automated send of the version, with the version's audience snapshot and
   * content hash.
   */
  const create = (input: {
    readonly campaignId: CampaignId;
    readonly versionId: AutomationVersionId;
    readonly at: Temporal.Instant;
  }): Effect.Effect<CampaignSendId, DatabaseQueryError, WorkspaceTransaction> =>
    db
      .select({
        audienceFilter: emailCampaignAutomationVersions.audienceFilter,
        contentHash: emailCampaignAutomationVersions.contentHash,
      })
      .from(emailCampaignAutomationVersions)
      .where(
        and(
          eq(emailCampaignAutomationVersions.id, input.versionId),
          eq(emailCampaignAutomationVersions.campaignId, input.campaignId)
        )
      )
      .pipe(
        Effect.flatMap(([version]) =>
          version === undefined
            ? Effect.die("Automation version of the send was not found.")
            : db
                .insert(emailCampaignSends)
                .values({
                  campaignId: input.campaignId,
                  automationVersionId: input.versionId,
                  audienceFilter: version.audienceFilter,
                  contentHash: version.contentHash,
                  createdAt: input.at,
                })
                .returning({ id: emailCampaignSends.id })
        ),
        Effect.flatMap(([send]) =>
          send === undefined
            ? Effect.die("Campaign send insert returned no row.")
            : Effect.succeed(send.id)
        )
      );

  /**
   * §5.9 step 2, after the runs moved to `sending`: freezes their
   * recipients and persists them as batch 0 from the profiles the unit
   * read, before any request. The delivery recheck skips whoever fails it;
   * rendering that fails fails the rest, as nothing was requested. A
   * `guarded` batch can only be requested through a guard
   * (`BatchRequest.Guarded`); `renderedByCustomer` carries each
   * recipient's rendering of the version's frozen Email Library email.
   *
   * A send whose frozen email issues discount codes prepares each
   * recipient's values under the unit's claim, after the recheck, so only
   * recipients it would mail get a code. A preparation left open for a
   * retry, or any other incomplete step, fails the commit, which rolls back
   * every code it issued, and the unit retries. None when no batch was
   * persisted: every recipient was skipped or failed.
   */
  const persistBatch = (input: {
    readonly sendId: CampaignSendId;
    readonly recipients: readonly BatchRecipient[];
    readonly profiles: BatchProfiles;
    readonly claim: BatchRequestClaim;
    readonly at: Temporal.Instant;
    readonly renderedByCustomer?: ReadonlyMap<
      DotyposCustomerId,
      RenderedCustomerEmail
    >;
    readonly guarded?: true;
  }): Effect.Effect<
    Option.Option<PersistedBatch>,
    DatabaseQueryError | AutomationUnitFetchFailure,
    WorkspaceTransaction
  > =>
    db
      .insert(emailCampaignRecipients)
      .values(
        input.recipients.map((recipient) => ({
          ...recipient,
          sendId: input.sendId,
          statusUpdatedAt: input.at,
        }))
      )
      .pipe(
        Effect.andThen(deliveredAttempt(input.sendId)),
        Effect.flatMap((send) =>
          batches.prepare({
            send: {
              ...send,
              ...(input.guarded && { guarded: true }),
              campaign: {
                ...send.campaign,
                ...(input.renderedByCustomer && {
                  renderedByCustomer: input.renderedByCustomer,
                }),
              },
            },
            recipients: input.recipients,
            profiles: Option.some(input.profiles),
            ...(send.campaign.publication && {
              withPreparationLease: unitClaimLease(input.claim, input.sendId),
            }),
          })
        ),
        Effect.tap(
          PreparedBatch.$match({
            Rendered: ({ preparationFailures = [] }) =>
              preparationFailures.some(
                ({ reason }) => reason === "preparation-unavailable"
              )
                ? Effect.fail(
                    new AutomationUnitFetchFailure({
                      code: "preparation-unavailable",
                    })
                  )
                : Effect.void,
            Unrendered: ({ cause }) =>
              Effect.logError("Automated send batch could not be rendered", {
                errorType: cause._tag,
              }),
          })
        ),
        // The unit read the profiles, so nothing here reads Dotypos.
        Effect.catchTags({
          DotyposUnavailable: Effect.die,
          DotyposRejected: Effect.die,
        }),
        Effect.flatMap((prepared) =>
          batches.persist({ prepared, at: input.at })
        ),
        Effect.catchTag("CampaignDeliveryIncomplete", (cause) =>
          Effect.fail(
            new AutomationUnitFetchFailure({
              code: "delivery-incomplete",
              cause,
            })
          )
        ),
        Effect.withSpan("AutomatedCampaignSend.persistBatch")
      );

  /**
   * The send's recipients still `pending` that no batch carries: those a
   * replanned personalized batch left behind.
   */
  const unbatchedPendingRecipients = (sendId: CampaignSendId) =>
    db
      .select({
        dotyposCustomerId: emailCampaignRecipients.dotyposCustomerId,
        locale: emailCampaignRecipients.locale,
      })
      .from(emailCampaignRecipients)
      .where(
        and(
          eq(emailCampaignRecipients.sendId, sendId),
          eq(emailCampaignRecipients.status, "pending"),
          notExists(
            db
              .select({ sendId: emailCampaignDeliveryBatches.sendId })
              .from(emailCampaignDeliveryBatches)
              .where(
                and(
                  eq(emailCampaignDeliveryBatches.sendId, sendId),
                  sql`${emailCampaignRecipients.dotyposCustomerId} = any(${emailCampaignDeliveryBatches.dotyposCustomerIds})`
                )
              )
          )
        )
      )
      .orderBy(emailCampaignRecipients.dotyposCustomerId);

  /**
   * Batches and requests a personalized send's pending recipients that no
   * batch carries, one batch at a time until none is left. A first request
   * that found recipients it may no longer mail replans: it settles them,
   * releases their codes and drops the batch, so the rest go out in the
   * next batch. Their preparations are sealed, so the next batch replays
   * the saved values and issues no new code.
   */
  const deliverUnbatched = Effect.fn("AutomatedCampaignSend.deliverUnbatched")(
    function* (input: {
      readonly send: DeliveredAttempt;
      readonly profiles: Option.Option<BatchProfiles>;
      readonly lease: WithCampaignDeliveryLease;
    }) {
      const outcomes: RequestedBatchOutcome[] = [];
      for (;;) {
        const recipients = yield* unbatchedPendingRecipients(input.send.sendId);
        if (recipients.length === 0) return outcomes;
        const prepared = yield* batches
          .prepare({
            send: input.send,
            recipients,
            profiles: input.profiles,
            withPreparationLease: input.lease,
          })
          .pipe(
            // Nothing was requested for them, so the unit retries.
            Effect.catchTags({
              DotyposUnavailable: () =>
                Effect.fail(
                  new CampaignDeliveryIncomplete(
                    automatedAttempt(input.send.sendId)
                  )
                ),
              DotyposRejected: () =>
                Effect.fail(
                  new CampaignDeliveryIncomplete(
                    automatedAttempt(input.send.sendId)
                  )
                ),
            })
          );
        if (
          prepared._tag === "Rendered" &&
          prepared.preparationFailures?.some(
            ({ reason }) => reason === "preparation-unavailable"
          )
        )
          return yield* new CampaignDeliveryIncomplete(
            automatedAttempt(input.send.sendId)
          );
        const at = yield* currentInstant;
        const persisted = yield* input.lease(
          unbatchedPendingRecipients(input.send.sendId).pipe(
            Effect.filterOrFail(
              (current) =>
                recipients.every(({ dotyposCustomerId }) =>
                  current.some(
                    (row) => row.dotyposCustomerId === dotyposCustomerId
                  )
                ),
              () =>
                new CampaignDeliveryIncomplete(
                  automatedAttempt(input.send.sendId)
                )
            ),
            Effect.andThen(batches.persist({ prepared, at }))
          )
        );
        if (Option.isNone(persisted) || prepared._tag !== "Rendered") continue;
        const batch = persisted.value;
        const outcome = yield* batches.request(
          BatchRequest.First({
            batch,
            messages: prepared.messages.filter((_, index) => {
              const recipient = prepared.reachable[index];
              return (
                recipient !== undefined &&
                batch.dotyposCustomerIds.includes(recipient.dotyposCustomerId)
              );
            }),
            personalized: { send: input.send, withLease: input.lease },
          })
        );
        outcomes.push({ batch, outcome });
      }
    }
  );

  /**
   * §5.9 step 3: requests the send's persisted batch under its key and
   * returns each batch's outcome for step 4. With the profiles the batch was
   * persisted from, it's the first request; without them it replays the
   * batch, re-reading its recipients, and past the replay window the batch
   * is `Unconfirmed`. A guarded send's batches go through `requestGuarded`
   * instead. A send already completed requests nothing. An unknown outcome
   * fails, so the unit retries the replay.
   *
   * A personalized send re-renders each email from the values saved when
   * the batch was persisted, never issuing a code again, and admits each
   * recipient under the unit's claim. A first request that replanned leaves
   * its remaining recipients to `deliverUnbatched`.
   */
  const submit = Effect.fn("AutomatedCampaignSend.submit")(
    function* (input: {
      readonly sendId: CampaignSendId;
      readonly profiles: Option.Option<BatchProfiles>;
      readonly claim: BatchRequestClaim;
      readonly requestGuarded?: (
        send: DeliveredAttempt,
        batch: PersistedBatch,
        frozenEmailVersionId: EmailVersionId | null,
        personalized: PersonalizedBatchRequest | undefined
      ) => Effect.Effect<
        BatchOutcome,
        CampaignDeliveryIncomplete | DatabaseQueryError
      >;
    }) {
      const found = yield* uncompletedAutomatedCampaign(input.sendId);
      if (Option.isNone(found))
        return AutomatedSendSubmission.AlreadyCompleted();

      const { campaign, frozenEmailVersionId } = found.value;
      const attempt = automatedAttempt(input.sendId);
      const send = { ...attempt, campaign };
      const lease = unitClaimLease(input.claim, input.sendId);
      const personalized: PersonalizedBatchRequest | undefined =
        campaign.publication && { send, withLease: lease };
      const requested = yield* batches.listRequested(attempt);
      const submitted = yield* Effect.forEach(
        requested,
        Effect.fnUntraced(function* (batch) {
          if (input.requestGuarded) {
            const outcome = yield* input.requestGuarded(
              send,
              batch,
              frozenEmailVersionId,
              personalized
            );
            return { batch, outcome };
          }
          const sendWithEmail =
            frozenEmailVersionId !== null && !personalized
              ? {
                  ...send,
                  campaign: {
                    ...send.campaign,
                    renderedByCustomer: yield* renderFrozenEmailForBatch(db, {
                      sendId: input.sendId,
                      batch,
                      frozenEmailVersionId,
                    }),
                  },
                }
              : send;
          const outcome = yield* batches.request(
            batchRequest({
              send: sendWithEmail,
              batch,
              profiles: input.profiles,
              personalized,
            })
          );
          return { batch, outcome };
        })
      );
      // A guarded send's batch holds its one run's recipient, so a replan
      // leaves nobody behind; an unguarded request would skip its guard.
      const rebatched =
        personalized && !input.requestGuarded
          ? yield* deliverUnbatched({ send, profiles: input.profiles, lease })
          : [];
      return AutomatedSendSubmission.Submitted({
        batches: [...submitted, ...rebatched],
        personalized: personalized !== undefined,
      });
    },
    (effect, input) =>
      effect.pipe(Effect.annotateLogs({ sendId: input.sendId }))
  );

  /**
   * §5.9 step 4, in the caller's transaction: records a submitted send's
   * batch outcomes on the batches and their recipients, then completes the
   * send. An automated send is never retried, so it completes however its
   * batch settled. Its campaign's status belongs to the automation's
   * lifecycle and stays as it is; its runs are the caller's. A personalized
   * send also records each recipient's offer outcome: a code stays issued
   * once its email was sent or may have been, and is released otherwise.
   */
  const settle = (input: {
    readonly sendId: CampaignSendId;
    readonly batches: readonly RequestedBatchOutcome[];
    readonly personalized: boolean;
    readonly at: Temporal.Instant;
  }): Effect.Effect<void, DatabaseQueryError, WorkspaceTransaction> =>
    Effect.forEach(
      input.batches,
      ({ batch, outcome }) =>
        batches.settle({
          batch,
          outcome,
          at: input.at,
          ...(input.personalized && { personalized: true }),
        }),
      { discard: true }
    ).pipe(
      Effect.andThen(
        db
          .update(emailCampaignSends)
          .set({ completedAt: input.at })
          .where(eq(emailCampaignSends.id, input.sendId))
      ),
      Effect.asVoid,
      Effect.withSpan("AutomatedCampaignSend.settle")
    );

  return { create, persistBatch, submit, settle };
});

/**
 * A batch's request from the deliver unit: its first with the profiles this
 * invocation read, or a replay by a unit claimed again.
 */
const batchRequest = (input: {
  readonly send: DeliveredAttempt;
  readonly batch: PersistedBatch;
  readonly profiles: Option.Option<BatchProfiles>;
  readonly personalized: PersonalizedBatchRequest | undefined;
}): BatchRequest =>
  Option.match(input.profiles, {
    onSome: (profiles) =>
      BatchRequest.Reproduced({
        send: input.send,
        batch: input.batch,
        profiles,
        ...(input.personalized && { personalized: input.personalized }),
      }),
    onNone: () =>
      BatchRequest.Replay({
        send: input.send,
        batch: input.batch,
        admit: Effect.void,
        ...(input.personalized && { personalized: input.personalized }),
      }),
  });
