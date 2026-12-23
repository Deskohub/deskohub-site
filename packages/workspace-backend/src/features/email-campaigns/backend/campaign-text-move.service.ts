import type { CampaignId } from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import type {
  CampaignContent,
  CampaignLocalizedContent,
} from "@deskohub/workspace-email-body/features/email-campaigns/body/campaign-content";
import { and, asc, eq, exists, isNull, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { Context, Data, Effect, Layer, Option, Schedule } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../../db/database.service";
import {
  type CampaignRow,
  emailCampaignAutomations,
  emailCampaignAutomationVersions,
  emailCampaignSends,
  emailCampaigns,
} from "../../../db/schema";
import { emails, emailVersions } from "../../../db/schema/emails";
import type { DatabaseQueryError } from "../../../db/sql-constraint";
import { hashCampaignContent } from "../body/campaign-content-hash";
import {
  decodePublishedDocument,
  hashPublishedCampaignEmail,
  writtenEmailDocument,
} from "./campaign-published-email";
import { onceCampaignSend } from "./campaign-send-selection";

/** Nothing about the campaign was changed; a later run tries it again. */
class CampaignTextNotMoved extends Data.TaggedError("CampaignTextNotMoved")<{
  readonly campaignId: CampaignId;
  /**
   * `text-differs`: the library email wouldn't be sent as the campaign's own
   * text is. `send-started`: the campaign was confirmed while the move
   * waited for it.
   */
  readonly reason: "text-differs" | "send-started";
}> {}

type CampaignTextMoveResult = {
  readonly moved: number;
  /** The campaigns this run couldn't move, left as they were. */
  readonly failed: readonly CampaignId[];
  /** Campaigns that still hold text of their own; 0 once the move is done. */
  readonly remaining: number;
};

interface ICampaignTextMove {
  /**
   * Gives each campaign that holds its own text a library email with it: one
   * version per text its automation versions and working copy hold, in that
   * order, so an editable campaign follows the working copy. What is sent,
   * to whom and with which consent check stays the same, and so do test
   * codes, dry runs and requested batches.
   *
   * A campaign moves in one transaction, or not at all. A run skips what an
   * earlier one moved, so it can be stopped at any point and run again.
   */
  readonly run: Effect.Effect<CampaignTextMoveResult, DatabaseQueryError>;
}

/** Moves campaigns' own texts to the Email Library. */
export class CampaignTextMove extends Context.Service<
  CampaignTextMove,
  ICampaignTextMove
>()("@deskohub-workspace/email-campaigns/CampaignTextMove") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;

      const campaignsWithOwnText = db
        .select({ id: emailCampaigns.id })
        .from(emailCampaigns)
        .where(
          or(
            holdsOwnText(emailCampaigns),
            exists(
              db
                .select({ id: emailCampaignAutomationVersions.id })
                .from(emailCampaignAutomationVersions)
                .where(
                  and(
                    eq(
                      emailCampaignAutomationVersions.campaignId,
                      emailCampaigns.id
                    ),
                    holdsOwnText(emailCampaignAutomationVersions)
                  )
                )
            )
          )
        )
        .orderBy(asc(emailCampaigns.id));

      const moveOne = (campaignId: CampaignId) =>
        transaction(moveCampaignText(campaignId)).pipe(
          // A lock held by a delivery or an administrator is short-lived.
          Effect.retry({
            times: 3,
            schedule: Schedule.exponential("250 millis"),
          }),
          Effect.as(Option.none<CampaignId>()),
          // A broken stored text can throw; it mustn't stop the others.
          Effect.catchCause((cause) =>
            Effect.logError(
              "A campaign's text stayed where it was",
              cause
            ).pipe(
              Effect.annotateLogs({ campaignId }),
              Effect.as(Option.some(campaignId))
            )
          )
        );

      return {
        run: Effect.gen(function* () {
          const found = yield* campaignsWithOwnText;
          const failed = (yield* Effect.forEach(found, ({ id }) =>
            moveOne(id)
          )).flatMap(Option.toArray);
          const { length: remaining } = yield* campaignsWithOwnText;
          return { moved: found.length - failed.length, failed, remaining };
        }).pipe(Effect.withSpan("CampaignTextMove.run")),
      } satisfies ICampaignTextMove;
    })
  );
}

/** Rows without a library email that aren't just an empty draft. */
const holdsOwnText = (table: {
  readonly emailId: AnyPgColumn;
  readonly content: AnyPgColumn;
}) => and(isNull(table.emailId), sql`${table.content} <> '{}'::jsonb`);

type OwnText = Pick<CampaignRow, "purpose" | "templateKey"> & {
  readonly content: CampaignLocalizedContent;
};

const moveCampaignText = Effect.fn("CampaignTextMove.moveCampaignText")(
  function* (campaignId: CampaignId) {
    const { db } = yield* WorkspaceTransaction;
    // Lock order: the automation, as every lifecycle operation, then an
    // existing send before its campaign, as delivery runs and retries.
    yield* db
      .select({ id: emailCampaignAutomations.campaignId })
      .from(emailCampaignAutomations)
      .where(eq(emailCampaignAutomations.campaignId, campaignId))
      .for("update");
    const sends = yield* db
      .select({ id: emailCampaignSends.id })
      .from(emailCampaignSends)
      .where(onceCampaignSend(campaignId))
      .for("update");
    const [campaign] = yield* db
      .select()
      .from(emailCampaigns)
      .where(eq(emailCampaigns.id, campaignId))
      .for("update");
    if (!campaign) return;
    if (
      campaign.delivery === "once" &&
      campaign.status !== "draft" &&
      sends.length === 0
    )
      return yield* new CampaignTextNotMoved({
        campaignId,
        reason: "send-started",
      });
    const versions = yield* db
      .select({
        id: emailCampaignAutomationVersions.id,
        purpose: emailCampaignAutomationVersions.purpose,
        templateKey: emailCampaignAutomationVersions.templateKey,
        content: emailCampaignAutomationVersions.content,
      })
      .from(emailCampaignAutomationVersions)
      .where(
        and(
          eq(emailCampaignAutomationVersions.campaignId, campaignId),
          holdsOwnText(emailCampaignAutomationVersions)
        )
      )
      .orderBy(asc(emailCampaignAutomationVersions.versionNumber));
    const workingCopy =
      campaign.emailId === null && Object.keys(campaign.content).length > 0;
    // Another move got here first.
    if (versions.length === 0 && !workingCopy) return;

    const publish = yield* libraryEmailOf(campaign);
    for (const version of versions) {
      const published = yield* publish(version);
      yield* db
        .update(emailCampaignAutomationVersions)
        .set({
          emailId: published.emailId,
          frozenEmailVersionId: published.versionId,
          content: {},
        })
        .where(eq(emailCampaignAutomationVersions.id, version.id));
    }
    if (!workingCopy) return;
    const published = yield* publish(campaign);
    yield* db
      .update(emailCampaignSends)
      .set({ frozenEmailVersionId: published.versionId })
      .where(onceCampaignSend(campaignId));
    yield* db
      .update(emailCampaigns)
      .set({ emailId: published.emailId, content: {} })
      .where(eq(emailCampaigns.id, campaignId));
  }
);

/**
 * Starts the campaign's library email and returns how to publish a text in
 * it. Publishing the text it published last returns that version again.
 */
const libraryEmailOf = Effect.fn("CampaignTextMove.libraryEmailOf")(function* (
  campaign: CampaignRow
) {
  const { db } = yield* WorkspaceTransaction;
  const [email] = yield* db
    .insert(emails)
    .values({ title: campaign.title })
    .returning({ id: emails.id });
  if (!email) return yield* Effect.die("Email insert returned no row.");
  const emailId = email.id;
  let latest:
    | {
        readonly hash: string;
        readonly versionId: typeof emailVersions.$inferSelect.id;
        readonly versionNumber: number;
      }
    | undefined;
  return Effect.fnUntraced(function* (text: OwnText) {
    const content: CampaignContent = {
      purpose: text.purpose,
      templateKey: text.templateKey,
      locales: text.content,
    };
    const hash = hashCampaignContent(content);
    if (latest?.hash === hash) return { emailId, versionId: latest.versionId };
    const document = writtenEmailDocument(content);
    const versionNumber = (latest?.versionNumber ?? 0) + 1;
    const [version] = yield* db
      .insert(emailVersions)
      .values({ emailId, versionNumber, document, requiredValueNames: [] })
      .returning({ id: emailVersions.id, document: emailVersions.document });
    if (!version)
      return yield* Effect.die("Email version insert returned no row.");
    // The hash covers all a send says, so what delivery reads is the same.
    const reads = decodePublishedDocument(version.document).pipe(
      Option.map((stored) =>
        hashPublishedCampaignEmail({ document: stored, versionId: version.id })
      )
    );
    if (!Option.contains(reads, hash))
      return yield* new CampaignTextNotMoved({
        campaignId: campaign.id,
        reason: "text-differs",
      });
    yield* db
      .update(emails)
      .set({ draft: document })
      .where(eq(emails.id, emailId));
    latest = { hash, versionId: version.id, versionNumber };
    return { emailId, versionId: version.id };
  });
});
