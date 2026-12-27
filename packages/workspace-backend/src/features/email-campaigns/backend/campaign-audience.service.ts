import { reportChanged } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import type { AudienceFilter } from "@deskohub/workspace-domain/features/email-campaigns/audience-filter";
import {
  audienceFilterUsage,
  ensureSavedAudienceFilter,
} from "@deskohub/workspace-domain/features/email-campaigns/audience-filter-usage";
import type { CampaignAudienceId } from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import {
  AudienceFilterCampaignNotFound,
  type AudienceFilterContextInvalid,
  CampaignAudienceInUse,
  CampaignAudienceNotFound,
} from "@deskohub/workspace-domain/features/email-campaigns/errors";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  type AnyColumn,
  and,
  asc,
  eq,
  inArray,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer } from "effect";
import type { SqlError } from "effect/sql";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  type CampaignAudienceRow,
  emailCampaignAudiences,
  emailCampaignAutomations,
  emailCampaignAutomationVersions,
  emailCampaigns,
} from "../../../db/schema";

type CampaignAudience = CampaignAudienceRow;

type CampaignAudienceInput = {
  readonly title: string;
  readonly filter: AudienceFilter;
};

export interface ICampaignAudienceService {
  readonly list: (input: {
    readonly includeArchived: boolean;
  }) => Effect.Effect<readonly CampaignAudience[], EffectDrizzleQueryError>;
  readonly get: (
    audienceId: CampaignAudienceId
  ) => Effect.Effect<
    CampaignAudience,
    CampaignAudienceNotFound | EffectDrizzleQueryError
  >;
  readonly create: (
    input: CampaignAudienceInput
  ) => Effect.Effect<
    CampaignAudience,
    | AudienceFilterContextInvalid
    | AudienceFilterCampaignNotFound
    | EffectDrizzleQueryError
  >;
  /** Draft campaigns follow the change; sent campaigns keep their snapshot. */
  readonly update: (
    input: {
      readonly audienceId: CampaignAudienceId;
    } & Partial<CampaignAudienceInput>
  ) => Effect.Effect<
    CampaignAudience,
    | CampaignAudienceNotFound
    | AudienceFilterContextInvalid
    | AudienceFilterCampaignNotFound
    | EffectDrizzleQueryError
  >;
  readonly archive: (
    audienceId: CampaignAudienceId
  ) => Effect.Effect<
    CampaignAudience,
    CampaignAudienceNotFound | EffectDrizzleQueryError | SqlError.SqlError
  >;
  /** Makes an archived audience selectable again. */
  readonly unarchive: (
    audienceId: CampaignAudienceId
  ) => Effect.Effect<
    CampaignAudience,
    CampaignAudienceNotFound | EffectDrizzleQueryError | SqlError.SqlError
  >;
  /**
   * Deletes an audience no draft campaign uses and no condition of a
   * non-archived automated campaign references, in its working copy or its
   * active version; sent campaigns detach.
   */
  readonly delete: (
    audienceId: CampaignAudienceId
  ) => Effect.Effect<
    void,
    | CampaignAudienceNotFound
    | CampaignAudienceInUse
    | EffectDrizzleQueryError
    | SqlError.SqlError
  >;
}

/** Saved campaign audiences: named filter trees that campaigns select. */
export class CampaignAudienceService extends Context.Service<
  CampaignAudienceService,
  ICampaignAudienceService
>()("@deskohub-workspace/email-campaigns/CampaignAudienceService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;

      const requireUpdated =
        (audienceId: CampaignAudienceId) =>
        (rows: readonly CampaignAudience[]) =>
          rows[0]
            ? Effect.succeed(rows[0])
            : Effect.fail(new CampaignAudienceNotFound({ audienceId }));

      /**
       * A saved audience holds what saved audiences can, and every campaign
       * whose emails it counts exists when it's saved. One deleted later
       * counts no emails.
       */
      const ensureWritableFilter = Effect.fn(
        "CampaignAudienceService.ensureWritableFilter"
      )(function* (filter: AudienceFilter) {
        yield* ensureSavedAudienceFilter(filter);
        const { specificCampaignIds } = audienceFilterUsage(filter);
        if (specificCampaignIds.length === 0) return;
        const found = yield* db
          .select({ id: emailCampaigns.id })
          .from(emailCampaigns)
          .where(inArray(emailCampaigns.id, [...specificCampaignIds]));
        const missing = specificCampaignIds.filter(
          (campaignId) => !found.some(({ id }) => id === campaignId)
        );
        if (missing.length > 0) {
          return yield* new AudienceFilterCampaignNotFound({
            campaignIds: missing,
          });
        }
      });

      const draftsUsing = (audienceId: CampaignAudienceId) =>
        db
          .select({ id: emailCampaigns.id })
          .from(emailCampaigns)
          .where(
            and(
              eq(emailCampaigns.audienceId, audienceId),
              eq(emailCampaigns.status, "draft")
            )
          )
          .orderBy(asc(emailCampaigns.id));

      /**
       * Non-archived automated campaigns whose working copy or active version
       * has a condition on the audience. Archived ones never evaluate again,
       * and runs of older versions fail the condition once it's gone.
       */
      const automationsReferencing = (audienceId: CampaignAudienceId) => {
        const references = (flow: AnyColumn) =>
          sql`jsonb_path_exists(${flow}, '$.steps[*].filter.** ? (@._tag == "InAudience" && @.audienceId == $id)', jsonb_build_object('id', ${audienceId}::text))`;
        return db
          .select({ id: emailCampaigns.id })
          .from(emailCampaignAutomations)
          .innerJoin(
            emailCampaigns,
            eq(emailCampaigns.id, emailCampaignAutomations.campaignId)
          )
          .leftJoin(
            emailCampaignAutomationVersions,
            eq(
              emailCampaignAutomationVersions.id,
              emailCampaignAutomations.activeVersionId
            )
          )
          .where(
            and(
              ne(emailCampaigns.status, "archived"),
              or(
                references(emailCampaignAutomations.flow),
                references(emailCampaignAutomationVersions.flow)
              )
            )
          )
          .orderBy(asc(emailCampaigns.id));
      };

      /**
       * Waits for campaigns assigning the audience to commit; they share-lock
       * its row first. Drafts are checked after the lock, so none can slip in
       * and be detached by the delete.
       */
      const deleteUnused = Effect.fn("CampaignAudienceService.deleteUnused")(
        function* (audienceId: CampaignAudienceId) {
          const [audience] = yield* db
            .select({ id: emailCampaignAudiences.id })
            .from(emailCampaignAudiences)
            .where(eq(emailCampaignAudiences.id, audienceId))
            .for("update");
          if (!audience) {
            return yield* new CampaignAudienceNotFound({ audienceId });
          }
          const drafts = yield* draftsUsing(audienceId);
          const automations = yield* automationsReferencing(audienceId);
          if (drafts.length > 0 || automations.length > 0) {
            return yield* new CampaignAudienceInUse({
              audienceId,
              draftCampaignIds: drafts.map(({ id }) => id),
              automationCampaignIds: automations.map(({ id }) => id),
            });
          }
          yield* db
            .delete(emailCampaignAudiences)
            .where(eq(emailCampaignAudiences.id, audienceId));
        }
      );

      /** Repeating it keeps when the audience was first archived. */
      const setArchived = (audienceId: CampaignAudienceId, archived: boolean) =>
        transaction(
          Effect.gen(function* () {
            const updatedAt = yield* currentInstant;
            const before = yield* db
              .select()
              .from(emailCampaignAudiences)
              .where(eq(emailCampaignAudiences.id, audienceId))
              .for("update")
              .pipe(Effect.flatMap(requireUpdated(audienceId)));
            const audience = yield* db
              .update(emailCampaignAudiences)
              .set({
                archivedAt: archived ? (before.archivedAt ?? updatedAt) : null,
                updatedAt,
              })
              .where(eq(emailCampaignAudiences.id, audienceId))
              .returning()
              .pipe(Effect.flatMap(requireUpdated(audienceId)));
            yield* reportChanged((before.archivedAt !== null) !== archived);
            return audience;
          })
        );

      return {
        list: Effect.fn("CampaignAudienceService.list")(function* ({
          includeArchived,
        }) {
          return yield* db
            .select()
            .from(emailCampaignAudiences)
            .where(
              includeArchived
                ? undefined
                : isNull(emailCampaignAudiences.archivedAt)
            )
            .orderBy(
              asc(emailCampaignAudiences.title),
              asc(emailCampaignAudiences.id)
            );
        }),
        get: Effect.fn("CampaignAudienceService.get")(function* (audienceId) {
          return yield* db
            .select()
            .from(emailCampaignAudiences)
            .where(eq(emailCampaignAudiences.id, audienceId))
            .pipe(Effect.flatMap(requireUpdated(audienceId)));
        }),
        create: Effect.fn("CampaignAudienceService.create")(function* (input) {
          yield* ensureWritableFilter(input.filter);
          const [audience] = yield* db
            .insert(emailCampaignAudiences)
            .values({ title: input.title, filter: input.filter })
            .returning();
          if (!audience) {
            return yield* Effect.die(
              "Campaign audience insert returned no row."
            );
          }
          return audience;
        }),
        update: Effect.fn("CampaignAudienceService.update")(function* ({
          audienceId,
          title,
          filter,
        }) {
          if (filter !== undefined) yield* ensureWritableFilter(filter);
          const updatedAt = yield* currentInstant;
          return yield* db
            .update(emailCampaignAudiences)
            .set({ title, filter, updatedAt })
            .where(eq(emailCampaignAudiences.id, audienceId))
            .returning()
            .pipe(Effect.flatMap(requireUpdated(audienceId)));
        }),
        archive: Effect.fn("CampaignAudienceService.archive")((audienceId) =>
          setArchived(audienceId, true)
        ),
        unarchive: Effect.fn("CampaignAudienceService.unarchive")(
          (audienceId) => setArchived(audienceId, false)
        ),
        delete: Effect.fn("CampaignAudienceService.delete")((audienceId) =>
          transaction(deleteUnused(audienceId))
        ),
      } satisfies ICampaignAudienceService;
    })
  );

  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
