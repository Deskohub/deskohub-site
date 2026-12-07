import type { AutomationVersionId } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-identifiers";
import type { CampaignId } from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import type { CampaignStatus } from "@deskohub/workspace-domain/features/email-campaigns/campaign-states";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceTransaction } from "../../../../db/database.service";
import {
  emailCampaignAutomations,
  emailCampaigns,
} from "../../../../db/schema";
import type { DatabaseQueryError } from "../../../../db/sql-constraint";

/*
 * The automation row is the lifecycle lock. Lock order, so no wait cycle
 * can form (§5.4): (1) this lock; (2) triggering `workspace_reservations`
 * rows `FOR SHARE`; (3) run rows by compare-and-set, in id order; (4) send,
 * recipient and batch rows; (5) unit rows; (6) the slot lock, under which
 * promotion locks only `planned` rows no one holds (`SKIP LOCKED`). Take it
 * first in the transaction. Intake alone takes one lock before it: all its
 * events' `customer_accounts` rows `FOR SHARE`, in id order, in one
 * statement. Their writers (a claim, a deletion, the legacy marking) take
 * no lock here and nothing holding one waits for an account row.
 * Activation, after this lock, takes the linked `emails` row and then the
 * `discounts` rows its email issues codes from `FOR SHARE`, in id order.
 * Discount deletion locks its row `FOR UPDATE` and takes no lock here; no
 * writer that locks `discounts` rows takes this lock afterwards.
 */

/**
 * An automation's lifecycle as of the lock grant. A missing automation row
 * (a deleted draft) reads with every field null, so it isn't active.
 */
export type AutomationLifecycleState = {
  readonly status: CampaignStatus | null;
  readonly activeVersionId: AutomationVersionId | null;
  readonly acceptingSince: Temporal.Instant | null;
  readonly resumedAt: Temporal.Instant | null;
  readonly nextFireAt: Temporal.Instant | null;
};

/**
 * Takes the lifecycle lock shared, for unit commits and planner writes, and
 * reads the lifecycle under it. Activate, pause, resume and archive hold
 * the lock exclusively while they change the campaign's status, so the
 * state stays as read until this transaction ends. Replay and settlement
 * take it only to serialise with archive.
 *
 * Two statements: after a lock wait, READ COMMITTED re-fetches only the
 * locked row, so one `FOR SHARE OF a` join could pair a pause's new
 * automation row with the campaign status from before it. The separate
 * read takes a fresh snapshot that sees every lifecycle commit made before
 * the grant.
 */
export const lockAutomationForEngine = (
  campaignId: CampaignId
): Effect.Effect<
  AutomationLifecycleState,
  DatabaseQueryError,
  WorkspaceTransaction
> => lockAutomation({ campaignId, strength: "share" });

/**
 * Takes the lifecycle lock exclusively, for activate, pause, resume and
 * archive, and reads the lifecycle under it. Only these operations write an
 * automated campaign's `status`, in the transaction that holds this lock.
 * Nothing else of the automation runs while it's held.
 */
export const lockAutomationForLifecycle = (
  campaignId: CampaignId
): Effect.Effect<
  AutomationLifecycleState,
  DatabaseQueryError,
  WorkspaceTransaction
> => lockAutomation({ campaignId, strength: "update" });

const missingAutomation: AutomationLifecycleState = {
  status: null,
  activeVersionId: null,
  acceptingSince: null,
  resumedAt: null,
  nextFireAt: null,
};

const lockAutomation = (input: {
  readonly campaignId: CampaignId;
  readonly strength: "share" | "update";
}) =>
  Effect.flatMap(WorkspaceTransaction, ({ db }) =>
    db
      .select({ locked: sql<number>`1` })
      .from(emailCampaignAutomations)
      .where(eq(emailCampaignAutomations.campaignId, input.campaignId))
      .for(input.strength)
      .pipe(
        Effect.flatMap(([locked]) =>
          locked === undefined
            ? Effect.succeed(missingAutomation)
            : readLifecycle(input.campaignId)
        )
      )
  );

const readLifecycle = (campaignId: CampaignId) =>
  Effect.flatMap(WorkspaceTransaction, ({ db }) =>
    db
      .select({
        status: emailCampaigns.status,
        activeVersionId: emailCampaignAutomations.activeVersionId,
        acceptingSince: emailCampaignAutomations.acceptingSince,
        resumedAt: emailCampaignAutomations.resumedAt,
        nextFireAt: emailCampaignAutomations.nextFireAt,
      })
      .from(emailCampaignAutomations)
      .innerJoin(
        emailCampaigns,
        eq(emailCampaigns.id, emailCampaignAutomations.campaignId)
      )
      .where(eq(emailCampaignAutomations.campaignId, campaignId))
      .pipe(
        Effect.map(
          ([state]): AutomationLifecycleState => state ?? missingAutomation
        )
      )
  );
