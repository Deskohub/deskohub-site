import { createHmac } from "node:crypto";
import type { AutomationRunId } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-identifiers";
import type { AutomationRunSkipReason } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-states";
import { and, eq, inArray, notExists } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Array as Arr, Data, Effect, Option, Order } from "effect";
import {
  type WorkspaceDatabaseClient,
  WorkspaceTransaction,
} from "../../../../db/database.service";
import {
  emailCampaignAutomationAddressClaims as addressClaims,
  emailCampaignAutomationScheduleFires as fires,
  emailCampaignAutomationRuns as runs,
} from "../../../../db/schema";
import { campaignMailboxOf } from "../../backend/campaign-mailbox";
import { loadCampaignSigningKeys } from "../../backend/campaign-signing-keys";
import { releasesCustomerClaim } from "./automation-customer-claims";
import type { AutomationRunEnding } from "./automation-run-transitions";
import { AutomationUnitDefect } from "./automation-unit-handler";

/**
 * A mailbox's keys within one scope, such as a schedule fire: one per
 * signing key, the current one first. A claim is stored under the first and
 * recognized under any, so rotating the secret mid-fire frees no address.
 */
export type AddressKeys = Arr.NonEmptyReadonlyArray<string>;

/**
 * Loads the function that keys an address within a scope. Keyed hashes, so
 * the engine still stores no address and nothing an address can be found
 * from without the secret; the scope keeps fires from being linked.
 */
export const loadAddressKeysOf = loadCampaignSigningKeys("address-claim").pipe(
  Effect.map(
    (signingKeys) =>
      (scope: readonly string[], email: string): AddressKeys =>
        Arr.map(signingKeys, (key) =>
          createHmac("sha256", key)
            .update(JSON.stringify([...scope, campaignMailboxOf(email)]))
            .digest("hex")
        )
  ),
  Effect.mapError(
    (cause) => new AutomationUnitDefect({ code: "signing-keys-invalid", cause })
  )
);

/** Why a run is skipped once another customer's run decided its address. */
export type AddressSkipReason = Extract<
  AutomationRunSkipReason,
  "already-sent-once" | "consent-withdrawn"
>;

/**
 * Whether a run that ends this way frees its address for another customer
 * in the fire. Only an ending that proves nothing was mailed does, and not
 * a withdrawn consent: whoever reads that mailbox asked for no marketing.
 */
export const releasesAddressClaim = (ending: AutomationRunEnding) =>
  releasesCustomerClaim(ending.outcome) &&
  !("reason" in ending && ending.reason === "consent-withdrawn");

/** What claiming its address told one run. */
export type AddressClaimVerdict = Data.TaggedEnum<{
  /** The run holds the address and may send. */
  Claimed: Record<never, never>;
  /** Another customer's run holds it and hasn't ended yet. */
  Pending: Record<never, never>;
  /** Another customer's run holds it for good. */
  Decided: { readonly reason: AddressSkipReason };
}>;
const AddressClaimVerdict = Data.taggedEnum<AddressClaimVerdict>();

/**
 * Claims each run's address for its schedule fire, one run per address,
 * preferring the earlier of `claimants`. The insert arbitrates between
 * transactions claiming at once; it goes in key order, so they can't
 * deadlock. A run that loses learns whether the holder's email is still
 * open. The runs that hold no claim yet are row-locked by the caller.
 */
export const claimAddresses = Effect.fn("automationAddressClaims.claim")(
  function* (input: {
    readonly claimants: readonly {
      readonly runId: AutomationRunId;
      readonly keys: AddressKeys;
    }[];
    readonly at: Temporal.Instant;
  }) {
    const { claimants } = input;
    const verdicts = new Map<AutomationRunId, AddressClaimVerdict>();
    if (claimants.length === 0) return verdicts;
    const { db } = yield* WorkspaceTransaction;
    const allKeys = claimants.flatMap(({ keys }) => keys);
    const heldEarlier = new Set(
      (yield* selectHolders(db, allKeys)).map(({ addressKey }) => addressKey)
    );
    const firstByAddress = new Map<string, AutomationRunId>();
    for (const { runId, keys } of claimants) {
      if (keys.some((key) => heldEarlier.has(key))) continue;
      if (!firstByAddress.has(keys[0])) firstByAddress.set(keys[0], runId);
    }
    const claimed =
      firstByAddress.size === 0
        ? []
        : yield* db
            .insert(addressClaims)
            .values(
              Arr.sort(
                [...firstByAddress].map(([addressKey, runId]) => ({
                  addressKey,
                  runId,
                  claimedAt: input.at,
                })),
                byAddressKey
              )
            )
            .onConflictDoNothing({ target: addressClaims.addressKey })
            .returning({ runId: addressClaims.runId });
    const won = new Set(claimed.map(({ runId }) => runId));
    const holders = new Map(
      won.size === claimants.length
        ? []
        : (yield* selectHolders(db, allKeys)).map((holder) => [
            holder.addressKey,
            holder,
          ])
    );
    for (const { runId, keys } of claimants) {
      const holder = Option.fromUndefinedOr(
        keys.map((key) => holders.get(key)).find((found) => found !== undefined)
      );
      verdicts.set(
        runId,
        won.has(runId)
          ? AddressClaimVerdict.Claimed()
          : // A holder that released the claim since frees it for the recheck.
            Option.match(
              Option.filter(holder, ({ status }) => status === "ended"),
              {
                onNone: () => AddressClaimVerdict.Pending(),
                onSome: ({ outcomeReason }) =>
                  AddressClaimVerdict.Decided({
                    reason: addressSkipReasonOf(outcomeReason),
                  }),
              }
            )
      );
    }
    return verdicts;
  }
);

/** The reason a run is skipped with, from what the address's holder ended with. */
export const addressSkipReasonOf = (
  holderReason: string | null
): AddressSkipReason =>
  holderReason === "consent-withdrawn"
    ? "consent-withdrawn"
    : "already-sent-once";

const selectHolders = (
  db: Pick<WorkspaceDatabaseClient, "select">,
  keys: readonly string[]
) =>
  db
    .select({
      addressKey: addressClaims.addressKey,
      status: runs.status,
      outcomeReason: runs.outcomeReason,
    })
    .from(addressClaims)
    .innerJoin(runs, eq(runs.id, addressClaims.runId))
    .where(inArray(addressClaims.addressKey, [...keys]));

const byAddressKey = Order.mapInput(
  Order.String,
  (claim: { readonly addressKey: string }) => claim.addressKey
);

/**
 * The runs whose claims no longer decide anything: their fire has entered
 * all its customers and none of its runs is open, so no run can ask for the
 * address again.
 */
export const settledAddressClaims = (
  db: Pick<WorkspaceDatabaseClient, "select">,
  limit: number
) => {
  const open = alias(runs, "open_runs");
  return db
    .select({ runId: addressClaims.runId })
    .from(addressClaims)
    .innerJoin(runs, eq(runs.id, addressClaims.runId))
    .where(
      and(
        notExists(
          db
            .select({ id: open.id })
            .from(open)
            .where(
              and(
                eq(open.campaignId, runs.campaignId),
                eq(open.triggerAt, runs.triggerAt),
                inArray(open.status, ["active", "sending"])
              )
            )
        ),
        notExists(
          db
            .select({ fireAt: fires.fireAt })
            .from(fires)
            .where(
              and(
                eq(fires.campaignId, runs.campaignId),
                eq(fires.fireAt, runs.triggerAt),
                eq(fires.status, "entering")
              )
            )
        )
      )
    )
    .limit(limit);
};
