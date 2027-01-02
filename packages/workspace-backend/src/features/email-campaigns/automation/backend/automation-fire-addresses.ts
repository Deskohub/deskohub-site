import { createHmac } from "node:crypto";
import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { AutomationRunId } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-identifiers";
import { automationTickAtOrAfter } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-ticks";
import type { CampaignPurpose } from "@deskohub/workspace-domain/features/email-campaigns/campaign-content";
import { campaignDeliveryBatchReplayWindow } from "@deskohub/workspace-domain/features/email-campaigns/campaign-delivery-batches";
import type { CampaignId } from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import { temporalInstantToIsoString } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { Array as Arr, Duration, Effect, Option } from "effect";
import {
  type WorkspaceDatabaseClient,
  WorkspaceTransaction,
} from "../../../../db/database.service";
import {
  emailCampaignAutomationFireAddresses as fireAddresses,
  emailCampaignAutomationScheduleFires as fires,
  emailCampaignAutomationRuns as runs,
  emailCampaignAutomationWorkUnits as units,
} from "../../../../db/schema";
import { WorkspaceLocks } from "../../../../db/workspace-locks";
import type { OneOffCampaignEmails } from "../../backend/campaign-candidate.repository";
import { campaignMailboxOf } from "../../backend/campaign-mailbox";
import { consentingCampaignCustomers } from "../../backend/campaign-reachability";
import { loadCampaignSigningKeys } from "../../backend/campaign-signing-keys";
import { DeliverVerdict } from "../automation-send-policies";
import { customerClaimReleasingOutcomes } from "./automation-customer-claims";
import { AutomationUnitDefect } from "./automation-unit-handler";

/*
 * Within a schedule fire the unit is the email address, not the customer:
 * the customers sharing one are judged together and get one email between
 * them. The fire remembers a keyed hash of every entrant's address until it
 * is over, so sharers are found whichever chunks they entered in, and its
 * runs wait up to an hour for everyone to enter before any is delivered.
 */

/**
 * An address's keys within one scope, such as a schedule fire: one per
 * signing key, the current one first. Any is recognized, so rotating the
 * secret mid-fire forgets no address.
 */
export type AddressKeys = Arr.NonEmptyReadonlyArray<string>;

/**
 * Loads the function that keys an address within a scope. Keyed hashes, so
 * the engine still stores no address and nothing an address can be found
 * from without the secret; the scope keeps fires from being linked.
 */
export const loadAddressKeysOf = loadCampaignSigningKeys("fire-address").pipe(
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

/** One customer's address in a schedule fire. */
export type FireAddress = {
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly fireAt: Temporal.Instant;
  readonly keys: AddressKeys;
};

/** The customers' addresses in one fire, keyed. */
export const fireAddressesOf = (input: {
  readonly campaignId: CampaignId;
  readonly fireAt: Temporal.Instant;
  readonly emails: ReadonlyMap<DotyposCustomerId, string>;
}): Effect.Effect<readonly FireAddress[], AutomationUnitDefect> =>
  input.emails.size === 0
    ? Effect.succeed([])
    : loadAddressKeysOf.pipe(
        Effect.map((addressKeysOf) =>
          [...input.emails].map(([dotyposCustomerId, email]) => ({
            dotyposCustomerId,
            fireAt: input.fireAt,
            keys: addressKeysOf(
              [input.campaignId, temporalInstantToIsoString(input.fireAt)],
              email
            ),
          }))
        )
      );

/**
 * Remembers the addresses, each as it is now: a customer whose profile email
 * changed since moves to the new one. An address keeps the oldest listed key
 * it already has in the fire, and its sharers are aligned to it, so every
 * check finds them by one key and a deployment that doesn't list a new
 * secret yet still recognizes it.
 */
export const recordFireAddresses = Effect.fn("automationFireAddresses.record")(
  function* (campaignId: CampaignId, addresses: readonly FireAddress[]) {
    if (addresses.length === 0) return;
    const { db } = yield* WorkspaceTransaction;
    const known = yield* db
      .select()
      .from(fireAddresses)
      .where(
        and(
          eq(fireAddresses.campaignId, campaignId),
          inArray(
            fireAddresses.fireAt,
            addresses.map(({ fireAt }) => fireAt)
          ),
          or(
            inArray(
              fireAddresses.dotyposCustomerId,
              addresses.map(({ dotyposCustomerId }) => dotyposCustomerId)
            ),
            inArray(
              fireAddresses.addressKey,
              addresses.flatMap(({ keys }) => keys)
            )
          )
        )
      );
    const inFire = new Set(known.map(({ addressKey }) => addressKey));
    const keptKeys = new Map<string, string>();
    for (const { keys } of addresses) {
      const kept = keys.findLast((key) => inFire.has(key)) ?? keys[0];
      for (const key of keys) keptKeys.set(key, kept);
    }
    const stored = new Map(
      known.map((row) => [entrantKey(row), row.addressKey])
    );
    const current = new Map(
      [
        ...known,
        ...addresses.map(({ keys, ...entrant }) => ({
          ...entrant,
          addressKey: keys[0],
        })),
      ].map(({ dotyposCustomerId, fireAt, addressKey }) => {
        const row = {
          campaignId,
          fireAt,
          dotyposCustomerId,
          addressKey: keptKeys.get(addressKey) ?? addressKey,
        };
        return [entrantKey(row), row];
      })
    );
    const changed = [...current]
      .filter(([entrant, { addressKey }]) => stored.get(entrant) !== addressKey)
      .map(([, row]) => row)
      // One lock order for commits that align the same address.
      .toSorted((a, b) => (a.dotyposCustomerId < b.dotyposCustomerId ? -1 : 1));
    if (changed.length === 0) return;
    yield* db
      .insert(fireAddresses)
      .values(changed)
      .onConflictDoUpdate({
        target: [
          fireAddresses.campaignId,
          fireAddresses.fireAt,
          fireAddresses.dotyposCustomerId,
        ],
        set: { addressKey: sql`excluded.address_key` },
      });
  }
);

const entrantKey = (entrant: {
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly fireAt: Temporal.Instant;
}) => `${entrant.fireAt.epochMilliseconds}:${entrant.dotyposCustomerId}`;

/** What a run's fire says about its address. */
export type JudgedAddress = {
  /** The other entrants sharing the address. */
  readonly sharers: readonly DotyposCustomerId[];
  /** What the sharers alone decide for the run, before its own policies. */
  readonly verdict: Option.Option<DeliverVerdict>;
};

/**
 * Judges the address of each run at its commit, under a lock that lets one
 * commit of the automation do so at a time, so two never mail one address.
 */
export const judgeFireAddresses = Effect.fn("automationFireAddresses.judge")(
  function* (input: {
    readonly campaignId: CampaignId;
    /** Whose consent counts: `marketing` for a Send that requires it. */
    readonly purpose: CampaignPurpose;
    readonly runs: readonly (FireAddress & {
      readonly runId: AutomationRunId;
    })[];
    readonly at: Temporal.Instant;
    /** When a run waiting for another customer's email is checked again. */
    readonly recheckAt: Temporal.Instant;
  }) {
    const judged = new Map<AutomationRunId, JudgedAddress>();
    if (input.runs.length === 0) return judged;
    const { db } = yield* WorkspaceTransaction;
    yield* WorkspaceLocks.automationFireDelivery(input.campaignId);
    yield* recordFireAddresses(input.campaignId, input.runs);
    const members = yield* db
      .select({
        dotyposCustomerId: fireAddresses.dotyposCustomerId,
        fireAt: fireAddresses.fireAt,
        addressKey: fireAddresses.addressKey,
      })
      .from(fireAddresses)
      .where(
        inArray(
          fireAddresses.addressKey,
          input.runs.flatMap(({ keys }) => keys)
        )
      );
    const sharedRuns = input.runs.map((run) => ({
      ...run,
      sharers: members.filter(
        (member) =>
          run.keys.includes(member.addressKey) &&
          member.dotyposCustomerId !== run.dotyposCustomerId
      ),
    }));
    const sharers = [
      ...new Set(
        sharedRuns.flatMap((run) =>
          run.sharers.map(({ dotyposCustomerId }) => dotyposCustomerId)
        )
      ),
    ];
    const consenting =
      sharers.length === 0
        ? new Set<DotyposCustomerId>()
        : yield* consentingCampaignCustomers({
            db,
            purpose: input.purpose,
            customerIds: sharers,
          });
    const mailings =
      sharers.length === 0
        ? new Map<string, AddressMailing>()
        : yield* mailingsOf(input.campaignId, sharers, input.runs);
    for (const run of sharedRuns) {
      judged.set(run.runId, {
        sharers: run.sharers.map(({ dotyposCustomerId }) => dotyposCustomerId),
        verdict: sharersVerdict({
          withdrawn: run.sharers.some(
            ({ dotyposCustomerId }) => !consenting.has(dotyposCustomerId)
          ),
          mailings: run.sharers.flatMap(
            (sharer) => mailings.get(entrantKey(sharer)) ?? []
          ),
          at: input.at,
          recheckAt: input.recheckAt,
        }),
      });
    }
    return judged;
  }
);

/** A sharer's email of the fire: gone out, or `sending` since an instant. */
type AddressMailing = {
  readonly sendingSince: Option.Option<Temporal.Instant>;
};

/** The fire's emails that reached, or may still reach, these customers. */
const mailingsOf = Effect.fnUntraced(function* (
  campaignId: CampaignId,
  customers: readonly DotyposCustomerId[],
  judged: readonly { readonly fireAt: Temporal.Instant }[]
) {
  const { db } = yield* WorkspaceTransaction;
  const rows = yield* db
    .select({
      dotyposCustomerId: runs.dotyposCustomerId,
      fireAt: runs.triggerAt,
      status: runs.status,
      updatedAt: runs.updatedAt,
    })
    .from(runs)
    .where(
      and(
        eq(runs.campaignId, campaignId),
        eq(runs.triggerKind, "schedule"),
        inArray(runs.dotyposCustomerId, [...customers]),
        inArray(
          runs.triggerAt,
          judged.map(({ fireAt }) => fireAt)
        ),
        isNotNull(runs.sendId),
        or(
          eq(runs.status, "sending"),
          notInArray(runs.outcome, [...customerClaimReleasingOutcomes])
        )
      )
    );
  return new Map(
    rows.map((row): [string, AddressMailing] => [
      entrantKey(row),
      {
        sendingSince:
          row.status === "sending" ? Option.some(row.updatedAt) : Option.none(),
      },
    ])
  );
});

/**
 * What the sharers decide: a withdrawn consent closes the address, an email
 * that went out or may have settles it, and one still being sent makes the
 * run wait, since a refused or skipped email leaves the address to it. Once
 * no replay can settle that email any more, it may have gone out.
 */
const sharersVerdict = (input: {
  readonly withdrawn: boolean;
  readonly mailings: readonly AddressMailing[];
  readonly at: Temporal.Instant;
  readonly recheckAt: Temporal.Instant;
}): Option.Option<DeliverVerdict> => {
  if (input.withdrawn) {
    return Option.some(DeliverVerdict.Skip({ reason: "consent-withdrawn" }));
  }
  if (input.mailings.length === 0) return Option.none();
  const mailed = Option.some(
    DeliverVerdict.Skip({ reason: "already-sent-once" })
  );
  let recheckAt = input.recheckAt;
  for (const { sendingSince } of input.mailings) {
    if (Option.isNone(sendingSince)) return mailed;
    const since = sendingSince.value;
    const givenUpAt = since.add(sendSettlesWithin);
    if (Temporal.Instant.compare(givenUpAt, input.at) <= 0) return mailed;
    // A send that is taking long is next checked when it's given up.
    if (
      Temporal.Instant.compare(since.add(frequentRechecksFor), input.at) <= 0
    ) {
      recheckAt = automationTickAtOrAfter(givenUpAt);
    }
  }
  return Option.some(
    DeliverVerdict.Defer({ recheckAt, cause: "shared-email-address" })
  );
};

const sendSettlesWithin = {
  milliseconds: Duration.toMillis(campaignDeliveryBatchReplayWindow),
} as const;
const frequentRechecksFor = { hours: 1 } as const;

/** Whether any of an address's customers was already sent the one email. */
export const anySharer = (
  customers: readonly DotyposCustomerId[],
  matching: ReadonlySet<DotyposCustomerId>
) => customers.some((id) => matching.has(id));

/** An address's one-off campaign emails: those of all its customers. */
export const sharedOneOffEmails = (
  customers: readonly DotyposCustomerId[],
  emails: ReadonlyMap<DotyposCustomerId, OneOffCampaignEmails>
): OneOffCampaignEmails => {
  const ofSharers = customers.flatMap((id) => emails.get(id) ?? []);
  return {
    latestReceivedAt:
      ofSharers
        .flatMap(({ latestReceivedAt }) => latestReceivedAt ?? [])
        .toSorted(Temporal.Instant.compare)
        .at(-1) ?? null,
    inFlight: ofSharers.some(({ inFlight }) => inFlight),
  };
};

/**
 * How long a fire's sends wait for all its customers to enter. A group that
 * can't be read must not hold the others' emails; one entering later is
 * still judged against what was sent.
 */
export const entryWait = { hours: 1 } as const;

/** Fires still entering customers whose sends still wait for them. */
export const fireHoldsSends = (at: Temporal.Instant) =>
  and(
    eq(fires.status, "entering"),
    gt(fires.createdAt, at.subtract(entryWait))
  );

export const enteringRunFire = and(
  eq(fires.campaignId, runs.campaignId),
  eq(fires.fireAt, runs.triggerAt),
  eq(runs.triggerKind, "schedule"),
  eq(fires.status, "entering")
);

/** The run's schedule fire, while it holds the run's send. */
export const holdingFire = (
  db: Pick<WorkspaceDatabaseClient, "select">,
  at: Temporal.Instant
) =>
  db
    .select({ fireAt: fires.fireAt })
    .from(fires)
    .where(and(enteringRunFire, fireHoldsSends(at)));

/**
 * Deletes the addresses of fires that are over: everyone has entered, or
 * the fire was dropped or failed, and no run can still ask for them. A send
 * no replay can settle any more doesn't keep its fire open, unless its unit
 * still works on it.
 */
export const pruneFireAddresses = (
  db: Pick<WorkspaceDatabaseClient, "select" | "selectDistinct" | "delete">,
  input: { readonly at: Temporal.Instant; readonly fireLimit: number }
) => {
  const over = db
    .selectDistinct({
      campaignId: fireAddresses.campaignId,
      fireAt: fireAddresses.fireAt,
    })
    .from(fireAddresses)
    .where(
      and(
        notExists(
          db
            .select({ fireAt: fires.fireAt })
            .from(fires)
            .where(
              and(
                eq(fires.campaignId, fireAddresses.campaignId),
                eq(fires.fireAt, fireAddresses.fireAt),
                eq(fires.status, "entering")
              )
            )
        ),
        notExists(
          db
            .select({ id: runs.id })
            .from(runs)
            .where(
              and(
                eq(runs.campaignId, fireAddresses.campaignId),
                eq(runs.triggerAt, fireAddresses.fireAt),
                eq(runs.triggerKind, "schedule"),
                or(
                  eq(runs.status, "active"),
                  and(
                    eq(runs.status, "sending"),
                    or(
                      gt(runs.updatedAt, input.at.subtract(sendSettlesWithin)),
                      exists(
                        db
                          .select({ id: units.id })
                          .from(units)
                          .where(
                            and(
                              eq(units.sendId, runs.sendId),
                              inArray(units.status, [
                                "planned",
                                "enqueued",
                                "claimed",
                              ])
                            )
                          )
                      )
                    )
                  )
                )
              )
            )
        )
      )
    )
    .limit(input.fireLimit);
  return db
    .delete(fireAddresses)
    .where(
      sql`(${fireAddresses.campaignId}, ${fireAddresses.fireAt}) in ${over}`
    )
    .returning({ fireAt: fireAddresses.fireAt });
};
