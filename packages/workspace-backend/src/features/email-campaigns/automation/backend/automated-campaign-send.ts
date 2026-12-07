import type { DotyposCustomerId } from "@deskohub/dotypos";
import {
  type EmailDocument,
  type EmailId,
  type EmailVersionId,
  emailDocumentUsesDiscounts,
  referencedEmailValueNames,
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
import { EmailPreparationRetry } from "../../../emails/values/preparation/email-value-generation";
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
import { loadCampaignSigningKeys } from "../../backend/campaign-signing-keys";
import {
  AutomationUnitDefect,
  AutomationUnitFetchFailure,
} from "./automation-unit-handler";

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

type FrozenEmailPersonalization =
  | { readonly _tag: "none" }
  | {
      readonly _tag: "personalized";
      readonly publication: NonNullable<DeliveredCampaign["publication"]>;
    }
  | { readonly _tag: "unsupported" };

/** Whether every value the email shows is a discount code. */
const referencesOnlyDiscountValues = (document: EmailDocument): boolean => {
  const referenced = referencedEmailValueNames(document);
  return document.values.every(
    (definition) =>
      !referenced.has(definition.name) || definition.source.kind === "discount"
  );
};

/**
 * The run outcome reason of a send whose frozen email can't be delivered
 * personalized; run settlement ends such runs `failed` with it.
 */
export const personalizationUnsupportedFailureCode = "evaluation-unavailable";

/**
 * A send's preparations retry temporary failures by retrying the deliver
 * unit, which keeps its claim and slot, rather than inside one attempt.
 */
const automatedPreparationRetry = { retries: 0, baseDelay: 0 };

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
   * so a unit whose claim was taken over writes nothing.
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
   * How a send's frozen Email Library email reaches each recipient. `none`:
   * it renders the same for everyone, or the version froze no email.
   * `personalized`: its values issue each recipient their own discount code,
   * prepared per recipient. `unsupported`: it uses discount values but
   * can't be delivered personalized (another email's version, a purpose or
   * template the campaign doesn't send, or customer or trigger values
   * beside the discounts); validation refuses such emails, so this fails
   * closed.
   */
  const frozenEmailPersonalization = (input: {
    readonly emailId: EmailId | null;
    readonly versionId: EmailVersionId | null;
    readonly templateKey: DeliveredCampaign["templateKey"];
  }): Effect.Effect<FrozenEmailPersonalization, DatabaseQueryError> => {
    const { emailId, versionId } = input;
    if (emailId === null || versionId === null)
      return Effect.succeed({ _tag: "none" });
    return getCampaignEmailVersion(db, versionId).pipe(
      Effect.map((version): FrozenEmailPersonalization => {
        if (
          version === undefined ||
          !emailDocumentUsesDiscounts(version.document)
        )
          return { _tag: "none" };
        return version.emailId === emailId &&
          version.document.purpose === "marketing" &&
          version.document.templateKey === input.templateKey &&
          referencesOnlyDiscountValues(version.document)
          ? { _tag: "personalized", publication: { emailId, versionId } }
          : { _tag: "unsupported" };
      })
    );
  };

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
      readonly personalization: FrozenEmailPersonalization["_tag"];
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
          return frozenEmailPersonalization({
            emailId,
            versionId: frozenEmailVersionId,
            templateKey: campaign.templateKey,
          }).pipe(
            Effect.map((personalization) =>
              Option.some({
                campaign: {
                  ...campaign,
                  ...(personalization._tag === "personalized" && {
                    publication: personalization.publication,
                  }),
                },
                frozenEmailVersionId,
                personalization: personalization._tag,
              })
            )
          );
        })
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
   * A send whose frozen email uses discount values only freezes its
   * recipients: `submit` prepares and batches them under the unit's claim,
   * so no code is issued inside the commit transaction.
   */
  const persistBatch = (input: {
    readonly sendId: CampaignSendId;
    readonly recipients: readonly BatchRecipient[];
    readonly profiles: BatchProfiles;
    readonly at: Temporal.Instant;
    readonly renderedByCustomer?: ReadonlyMap<
      DotyposCustomerId,
      RenderedCustomerEmail
    >;
    readonly guarded?: true;
  }): Effect.Effect<void, DatabaseQueryError, WorkspaceTransaction> =>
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
        Effect.andThen(
          automatedCampaignOf(eq(emailCampaignSends.id, input.sendId))
        ),
        Effect.map(Option.getOrThrow),
        Effect.flatMap(({ campaign, personalization }) =>
          personalization === "none"
            ? persistRenderedBatch(input, {
                ...automatedAttempt(input.sendId),
                campaign,
              })
            : Effect.void
        ),
        Effect.withSpan("AutomatedCampaignSend.persistBatch")
      );

  const persistRenderedBatch = (
    input: Parameters<typeof persistBatch>[0],
    send: DeliveredAttempt
  ) =>
    batches
      .prepare({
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
      })
      .pipe(
        Effect.tap(
          PreparedBatch.$match({
            Rendered: () => Effect.void,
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
          CampaignDeliveryIncomplete: Effect.die,
        }),
        Effect.flatMap((prepared) =>
          batches
            .persist({ prepared, at: input.at })
            .pipe(Effect.catchTag("CampaignDeliveryIncomplete", Effect.die))
        ),
        Effect.asVoid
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
   * A personalized send's batch request: through the guard for a guarded
   * send, else its first request with the messages just prepared.
   */
  type RequestGuarded = (
    send: DeliveredAttempt,
    batch: PersistedBatch,
    frozenEmailVersionId: EmailVersionId | null,
    personalized: PersonalizedBatchRequest | undefined
  ) => Effect.Effect<
    BatchOutcome,
    CampaignDeliveryIncomplete | DatabaseQueryError
  >;

  /**
   * Prepares, batches and requests a personalized send's pending recipients
   * that no batch carries, one batch at a time until none is left. The
   * delivery recheck runs before each recipient's values are prepared under
   * the unit's claim, so only recipients it would mail get a code. A
   * preparation left open for a retry stops the submission and the unit
   * retries; one sealed already replays its saved values, never issuing
   * again. A first request that found recipients it may no longer mail
   * replans: it settles them, releases their codes and drops the batch, so
   * the rest go out in the next batch.
   */
  const deliverUnbatched = Effect.fn("AutomatedCampaignSend.deliverUnbatched")(
    function* (input: {
      readonly send: DeliveredAttempt;
      readonly frozenEmailVersionId: EmailVersionId | null;
      readonly profiles: Option.Option<BatchProfiles>;
      readonly lease: WithCampaignDeliveryLease;
      readonly requestGuarded: RequestGuarded | undefined;
    }) {
      const send: DeliveredAttempt = {
        ...input.send,
        ...(input.requestGuarded && { guarded: true }),
      };
      const personalized = { send: input.send, withLease: input.lease };
      const outcomes: RequestedBatchOutcome[] = [];
      for (;;) {
        const recipients = yield* unbatchedPendingRecipients(send.sendId);
        if (recipients.length === 0) return outcomes;
        const prepared = yield* batches
          .prepare({
            send,
            recipients,
            profiles: input.profiles,
            withPreparationLease: input.lease,
          })
          .pipe(
            Effect.provideService(
              EmailPreparationRetry,
              automatedPreparationRetry
            ),
            // Nothing was requested for them, so the unit retries.
            Effect.catchTags({
              DotyposUnavailable: (cause) =>
                Effect.fail(AutomationUnitFetchFailure.fromDotypos(cause)),
              DotyposRejected: (cause) =>
                Effect.fail(AutomationUnitFetchFailure.fromDotypos(cause)),
            })
          );
        if (
          prepared._tag === "Rendered" &&
          prepared.preparationFailures?.some(
            ({ reason }) => reason === "preparation-unavailable"
          )
        )
          return yield* new AutomationUnitFetchFailure({
            code: "preparation-unavailable",
          });
        const at = yield* currentInstant;
        const persisted = yield* input.lease(
          unbatchedPendingRecipients(send.sendId).pipe(
            Effect.filterOrFail(
              (current) =>
                recipients.every(({ dotyposCustomerId }) =>
                  current.some(
                    (row) => row.dotyposCustomerId === dotyposCustomerId
                  )
                ),
              () =>
                new CampaignDeliveryIncomplete(automatedAttempt(send.sendId))
            ),
            Effect.andThen(batches.persist({ prepared, at }))
          )
        );
        if (Option.isNone(persisted)) continue;
        const batch = persisted.value;
        if (input.requestGuarded) {
          const outcome = yield* input.requestGuarded(
            input.send,
            batch,
            input.frozenEmailVersionId,
            personalized
          );
          outcomes.push({ batch, outcome });
          continue;
        }
        // An unrendered batch failed its recipients when it persisted.
        if (prepared._tag !== "Rendered") continue;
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
            personalized,
          })
        );
        outcomes.push({ batch, outcome });
      }
    }
  );

  /**
   * A send whose frozen email can't be delivered personalized: its pending
   * recipients fail before any value is prepared, so no code is issued, and
   * run settlement ends their runs `failed`.
   */
  const failUnsupportedPersonalization = (
    sendId: CampaignSendId,
    lease: WithCampaignDeliveryLease
  ) =>
    Effect.logError(
      "Automated send's frozen email can't be delivered personalized"
    ).pipe(
      Effect.andThen(currentInstant),
      Effect.flatMap((at) =>
        lease(
          db
            .update(emailCampaignRecipients)
            .set({
              status: "failed",
              failureCode: personalizationUnsupportedFailureCode,
              statusUpdatedAt: at,
            })
            .where(
              and(
                eq(emailCampaignRecipients.sendId, sendId),
                eq(emailCampaignRecipients.status, "pending")
              )
            )
        )
      ),
      Effect.asVoid
    );

  /**
   * Personalized recipient payloads are pinned with the campaign signing
   * keys; checking them before any value is prepared keeps a broken
   * configuration from issuing codes, and names it on the unit.
   */
  const requireRecipientPayloadKeys = loadCampaignSigningKeys(
    "recipient-payload"
  ).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Campaign recipient payload signing keys are invalid", {
        errorType: cause._tag,
      })
    ),
    Effect.mapError(
      (cause) =>
        new AutomationUnitDefect({ code: "signing-keys-invalid", cause })
    ),
    Effect.asVoid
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
   * A personalized send re-renders each requested email from the values
   * saved for its recipient, never issuing a code again, and admits each
   * recipient under the unit's claim; `deliverUnbatched` then prepares and
   * requests every recipient no batch carries yet. A pass reminder never
   * delivers personalized, so its discount email fails closed.
   */
  const submit = Effect.fn("AutomatedCampaignSend.submit")(
    function* (input: {
      readonly sendId: CampaignSendId;
      readonly profiles: Option.Option<BatchProfiles>;
      readonly claim: BatchRequestClaim;
      readonly passReminder?: true;
      readonly requestGuarded?: RequestGuarded;
    }) {
      const found = yield* uncompletedAutomatedCampaign(input.sendId);
      if (Option.isNone(found))
        return AutomatedSendSubmission.AlreadyCompleted();

      const { campaign, frozenEmailVersionId, personalization } = found.value;
      const attempt = automatedAttempt(input.sendId);
      const send = { ...attempt, campaign };
      const lease = unitClaimLease(input.claim, input.sendId);
      if (
        personalization === "unsupported" ||
        (personalization === "personalized" && input.passReminder)
      ) {
        yield* failUnsupportedPersonalization(input.sendId, lease);
        return AutomatedSendSubmission.Submitted({
          batches: [],
          personalized: false,
        });
      }
      const personalized: PersonalizedBatchRequest | undefined =
        campaign.publication && { send, withLease: lease };
      if (personalized) yield* requireRecipientPayloadKeys;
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
      const unbatched = personalized
        ? yield* deliverUnbatched({
            send,
            frozenEmailVersionId,
            profiles: input.profiles,
            lease,
            requestGuarded: input.requestGuarded,
          })
        : [];
      return AutomatedSendSubmission.Submitted({
        batches: [...submitted, ...unbatched],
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
