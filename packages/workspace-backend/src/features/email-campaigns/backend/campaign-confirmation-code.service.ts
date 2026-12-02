import { createHmac } from "node:crypto";
import type { EmailVersionId } from "@deskohub/workspace-admin-api";
import {
  type CampaignConfirmationCode,
  type CampaignId,
  type CampaignSendId,
  campaignConfirmationCodeSchema,
} from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import { isOnceCampaign } from "@deskohub/workspace-domain/features/email-campaigns/campaign-states";
import {
  CampaignConfirmationRejected,
  type CampaignConfirmationRejection,
  CampaignDeliveryMismatch,
  CampaignNotFound,
  CampaignReadOnly,
} from "@deskohub/workspace-domain/features/email-campaigns/errors";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { NodeCrypto } from "@effect/platform-node";
import { and, eq, isNull } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer, Match, type PlatformError } from "effect";
import { SecureRandom } from "effect/crypto";
import type { SqlError } from "effect/sql";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  type CampaignRow,
  emailCampaignConfirmationCodes,
  emailCampaigns,
} from "../../../db/schema";
import {
  type CampaignContentHash,
  hashCampaignContent,
  hashCampaignEmailVersion,
} from "../body/campaign-content-hash";
import { lockCampaignEmailPublication } from "./campaign-published-email";
import { loadCampaignSigningKeys } from "./campaign-signing-keys";
import {
  type CampaignSendFreeze,
  OnceCampaignLifecycle,
} from "./once-campaign-lifecycle";

const campaignConfirmationCodeLifetime = () =>
  Temporal.Duration.from({
    hours: 24,
  });

/** Unambiguous uppercase letters and digits; 256 is a multiple of its length. */
const codeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const codeLength = 8;

/** Failed confirmations a code survives; the last one supersedes it. */
const maxFailedConfirmationAttempts = 5;

/** Accepts the code as typed: any case, spaces, or a separating hyphen. */
const normalizeCampaignConfirmationCode = (typed: string) =>
  typed.toUpperCase().replaceAll(/[\s-]/g, "");

/**
 * Keys the code hashes with a secret outside the database: a 40-bit code
 * under a plain or salted hash falls to an offline search, while online
 * guessing is capped by the attempt limit.
 */
const loadCodeHashKey = loadCampaignSigningKeys("confirmation-code").pipe(
  Effect.map(([signing]) => signing)
);

type IssuedCampaignConfirmationCode = {
  readonly code: CampaignConfirmationCode;
  readonly expiresAt: Temporal.Instant;
};

type ConfirmedCampaignSend = {
  readonly campaign: CampaignRow;
  readonly sendId: CampaignSendId;
};

type CampaignDraftError =
  | CampaignNotFound
  | CampaignReadOnly
  | CampaignDeliveryMismatch
  | EffectDrizzleQueryError
  | SqlError.SqlError;

type CampaignConfirmationCodeRow =
  typeof emailCampaignConfirmationCodes.$inferSelect;

/**
 * What a typed code does to the campaign's current code. `NoCurrentCode`
 * leaves no live code to count an attempt against.
 */
type ConfirmationVerdict =
  | { readonly _tag: "Confirm" }
  | {
      readonly _tag: "Reject";
      readonly reason: CampaignConfirmationRejection;
    }
  | {
      readonly _tag: "FailAttempt";
      readonly current: CampaignConfirmationCodeRow;
    }
  | { readonly _tag: "NoCurrentCode" };

const judgeConfirmation = ({
  current,
  codeHash,
  contentHash,
  now,
}: {
  readonly current: CampaignConfirmationCodeRow | undefined;
  readonly codeHash: string;
  readonly contentHash: CampaignContentHash;
  readonly now: Temporal.Instant;
}): ConfirmationVerdict => {
  if (current === undefined) return { _tag: "NoCurrentCode" };
  if (Temporal.Instant.compare(current.expiresAt, now) <= 0) {
    return current.codeHash === codeHash
      ? { _tag: "Reject", reason: "expired" }
      : { _tag: "NoCurrentCode" };
  }
  if (current.codeHash !== codeHash) return { _tag: "FailAttempt", current };
  if (current.contentHash !== contentHash) {
    return { _tag: "Reject", reason: "content-changed" };
  }
  return { _tag: "Confirm" };
};

const staleCodeRejection = (
  row: CampaignConfirmationCodeRow | undefined
): CampaignConfirmationRejection => {
  if (row === undefined) return "unknown-code";
  return row.failedAttempts >= maxFailedConfirmationAttempts
    ? "too-many-attempts"
    : "superseded";
};

export interface ICampaignConfirmationCodeService {
  /**
   * Issues the code a test send delivers, bound to the hash of the content
   * that test send rendered. It supersedes the campaign's earlier codes.
   */
  readonly issue: (input: {
    readonly campaignId: CampaignId;
    readonly contentHash: CampaignContentHash;
  }) => Effect.Effect<
    IssuedCampaignConfirmationCode,
    CampaignDraftError | PlatformError.PlatformError
  >;
  /**
   * Consumes the typed code, moves the campaign from Draft to Sending, and
   * freezes `send` into the campaign's send record, all in one transaction.
   * The code must be the campaign's current unexpired code and match the
   * content the campaign has under the same row lock that content edits wait
   * on. A wrong code counts as a failed attempt against the current one.
   */
  readonly confirm: (input: {
    readonly campaignId: CampaignId;
    readonly code: string;
    readonly send: CampaignSendFreeze;
  }) => Effect.Effect<
    ConfirmedCampaignSend,
    CampaignDraftError | CampaignConfirmationRejected
  >;
}

export class CampaignConfirmationCodeService extends Context.Service<
  CampaignConfirmationCodeService,
  ICampaignConfirmationCodeService
>()("@deskohub-workspace/email-campaigns/CampaignConfirmationCodeService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;
      const secureRandom = yield* SecureRandom.SecureRandom;
      const codeHashKey = yield* loadCodeHashKey;

      const hashCode = (campaignId: CampaignId, code: string) =>
        createHmac("sha256", codeHashKey)
          .update(`${campaignId}:${code}`)
          .digest("hex");

      const makeCode = secureRandom
        .randomBytes(codeLength)
        .pipe(
          Effect.map((bytes) =>
            campaignConfirmationCodeSchema.make(
              Array.from(
                bytes,
                (byte) => codeAlphabet[byte % codeAlphabet.length]
              ).join("")
            )
          )
        );

      /**
       * Locks a one-off Draft's row for the rest of the transaction. Content edits
       * update the same row, so they wait for the lock and then see the
       * campaign's new status.
       */
      const lockDraft = Effect.fn("CampaignConfirmationCodeService.lockDraft")(
        function* (campaignId: CampaignId) {
          const [campaign] = yield* db
            .select()
            .from(emailCampaigns)
            .where(eq(emailCampaigns.id, campaignId))
            .for("update");
          if (!campaign) return yield* new CampaignNotFound({ campaignId });
          if (!isOnceCampaign(campaign)) {
            return yield* new CampaignDeliveryMismatch({
              campaignId,
              delivery: campaign.delivery,
            });
          }
          if (campaign.status !== "draft") {
            return yield* new CampaignReadOnly({
              campaignId,
              status: campaign.status,
            });
          }
          return campaign;
        }
      );

      const findCurrentCode = (campaignId: CampaignId) =>
        db
          .select()
          .from(emailCampaignConfirmationCodes)
          .where(
            and(
              eq(emailCampaignConfirmationCodes.campaignId, campaignId),
              isNull(emailCampaignConfirmationCodes.supersededAt)
            )
          )
          .pipe(Effect.map(([current]) => current));

      /** Explains a typed code that isn't the current one. */
      const explainStaleCode = (input: {
        readonly campaignId: CampaignId;
        readonly codeHash: string;
      }) =>
        db
          .select()
          .from(emailCampaignConfirmationCodes)
          .where(
            and(
              eq(emailCampaignConfirmationCodes.campaignId, input.campaignId),
              eq(emailCampaignConfirmationCodes.codeHash, input.codeHash)
            )
          )
          .pipe(Effect.map(([row]) => staleCodeRejection(row)));

      const replaceCurrentCode = (code: {
        readonly campaignId: CampaignId;
        readonly codeHash: string;
        readonly contentHash: CampaignContentHash;
        readonly issuedAt: Temporal.Instant;
        readonly expiresAt: Temporal.Instant;
      }) =>
        lockDraft(code.campaignId).pipe(
          Effect.andThen(
            db
              .update(emailCampaignConfirmationCodes)
              .set({ supersededAt: code.issuedAt })
              .where(
                and(
                  eq(
                    emailCampaignConfirmationCodes.campaignId,
                    code.campaignId
                  ),
                  isNull(emailCampaignConfirmationCodes.supersededAt)
                )
              )
          ),
          Effect.andThen(db.insert(emailCampaignConfirmationCodes).values(code))
        );

      const consumeCode = (input: {
        readonly campaign: CampaignRow;
        readonly codeHash: string;
        readonly contentHash: CampaignContentHash;
        readonly frozenEmailVersionId: EmailVersionId | null;
        readonly now: Temporal.Instant;
      }) =>
        db
          .update(emailCampaignConfirmationCodes)
          .set({ confirmedAt: input.now })
          .where(
            and(
              eq(emailCampaignConfirmationCodes.campaignId, input.campaign.id),
              eq(emailCampaignConfirmationCodes.codeHash, input.codeHash)
            )
          )
          .pipe(
            Effect.as({
              _tag: "Confirm" as const,
              contentHash: input.contentHash,
              frozenEmailVersionId: input.frozenEmailVersionId,
              now: input.now,
            })
          );

      /** Counts a failed attempt; the last allowed one supersedes the code. */
      const recordFailedAttempt = Effect.fn(
        "CampaignConfirmationCodeService.recordFailedAttempt"
      )(function* (input: {
        readonly current: CampaignConfirmationCodeRow;
        readonly codeHash: string;
        readonly now: Temporal.Instant;
      }) {
        const failedAttempts = input.current.failedAttempts + 1;
        const exhausted = failedAttempts >= maxFailedConfirmationAttempts;
        yield* db
          .update(emailCampaignConfirmationCodes)
          .set({
            failedAttempts,
            supersededAt: exhausted ? input.now : null,
          })
          .where(
            and(
              eq(
                emailCampaignConfirmationCodes.campaignId,
                input.current.campaignId
              ),
              eq(
                emailCampaignConfirmationCodes.codeHash,
                input.current.codeHash
              )
            )
          );
        if (exhausted) return "too-many-attempts" as const;
        return yield* explainStaleCode({
          campaignId: input.current.campaignId,
          codeHash: input.codeHash,
        });
      });

      /**
       * Runs in one transaction under the campaign lock, and returns a
       * rejection instead of failing so a counted attempt commits.
       */
      const confirmLocked = (input: {
        readonly campaignId: CampaignId;
        readonly codeHash: string;
        readonly send: CampaignSendFreeze;
      }) =>
        OnceCampaignLifecycle.startSending({
          campaignId: input.campaignId,
          send: input.send,
          check: Effect.fnUntraced(function* (campaign) {
            const publication = campaign.emailId
              ? yield* lockCampaignEmailPublication(campaign.emailId)
              : undefined;
            if (
              campaign.emailId &&
              (!publication ||
                campaign.purpose !== publication.document.purpose ||
                campaign.templateKey !== publication.document.templateKey ||
                Object.keys(campaign.content).length > 0)
            ) {
              return {
                _tag: "Rejected" as const,
                reason: "content-changed" as const,
              };
            }
            const contentHash = publication
              ? hashCampaignEmailVersion(publication.versionId)
              : hashCampaignContent({
                  purpose: campaign.purpose,
                  templateKey: campaign.templateKey,
                  locales: campaign.content,
                });
            return yield* Effect.succeed({
              ...input,
              campaign,
              contentHash,
              frozenEmailVersionId: publication?.versionId ?? null,
            }).pipe(
              Effect.bind("now", () => currentInstant),
              Effect.bind("current", ({ campaignId }) =>
                findCurrentCode(campaignId)
              ),
              Effect.let("verdict", judgeConfirmation),
              Effect.flatMap(({ verdict, ...confirmation }) =>
                Match.value(verdict).pipe(
                  Match.tagsExhaustive({
                    Confirm: () => consumeCode(confirmation),
                    Reject: ({ reason }) =>
                      Effect.succeed({ _tag: "Rejected" as const, reason }),
                    FailAttempt: ({ current }) =>
                      recordFailedAttempt({ ...confirmation, current }).pipe(
                        Effect.map((reason) => ({
                          _tag: "Rejected" as const,
                          reason,
                        }))
                      ),
                    NoCurrentCode: () =>
                      explainStaleCode(confirmation).pipe(
                        Effect.map((reason) => ({
                          _tag: "Rejected" as const,
                          reason,
                        }))
                      ),
                  })
                )
              )
            );
          }),
        });

      return {
        issue: (input) =>
          Effect.succeed(input).pipe(
            Effect.bind("code", () => makeCode),
            Effect.bind("issuedAt", () => currentInstant),
            Effect.let("expiresAt", ({ issuedAt }) =>
              issuedAt.add(campaignConfirmationCodeLifetime())
            ),
            Effect.tap(({ code, ...issued }) =>
              transaction(
                replaceCurrentCode({
                  ...issued,
                  codeHash: hashCode(issued.campaignId, code),
                })
              )
            ),
            Effect.map(({ code, expiresAt }) => ({ code, expiresAt })),
            Effect.withSpan("CampaignConfirmationCodeService.issue")
          ),
        confirm: ({ campaignId, code, send }) =>
          transaction(
            confirmLocked({
              campaignId,
              send,
              codeHash: hashCode(
                campaignId,
                normalizeCampaignConfirmationCode(code)
              ),
            })
          ).pipe(
            Effect.flatMap((outcome) =>
              Match.valueTags(outcome, {
                Confirmed: ({ campaign, sendId }) =>
                  Effect.succeed({ campaign, sendId }),
                Rejected: ({ reason }) =>
                  Effect.fail(
                    new CampaignConfirmationRejected({ campaignId, reason })
                  ),
              })
            ),
            Effect.withSpan("CampaignConfirmationCodeService.confirm")
          ),
      } satisfies ICampaignConfirmationCodeService;
    })
  );

  static Live = this.Default.pipe(
    Layer.provide(Layer.mergeAll(WorkspaceDatabase.Default, NodeCrypto.layer))
  );
}
