import "@/shared/testing/workspace-test-env";

import { expect, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import * as m from "@deskohub/i18n/paraglide/messages";
import { CurrentCustomerAccount } from "@deskohub/workspace-backend/features/account/backend/current-customer-account";
import { CustomerAccountRepository } from "@deskohub/workspace-backend/features/account/backend/customer-account.repository";
import { listPublishedPaymentDocuments } from "@deskohub/workspace-backend/features/legal/published-payment-documents";
import { CoworkPassesReleaseGate } from "@deskohub/workspace-backend/features/passes/backend/cowork-passes-release-gate";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "@deskohub/workspace-backend/features/passes/backend/cowork-unlimited-auto-renewal-release-gate";
import { repriceEntryPackPurchase } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-purchase";
import { settlePassPurchase } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-settlement";
import { loadEntryPackStatus } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-status";
import { listHeldUnlimitedPasses } from "@deskohub/workspace-backend/features/passes/backend/held-unlimited-passes";
import {
  endPassRenewal,
  endRenewalForCustomer,
} from "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewal-ledger";
import {
  findPendingUnlimitedRenewal,
  requireUnlimitedPassWindow,
} from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-orders";
import {
  beginUnlimitedPassPurchase,
  loadUnlimitedCheckoutContinuation,
  readUnlimitedCheckoutRenewal,
} from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-purchase";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  orders,
  passPurchases,
  paymentAttempts,
  unlimitedRenewalAgreements,
  unlimitedRenewalNotices,
  workspaceReservations,
} from "@/db/schema";
import { authUser } from "@/db/schema/auth";
import { orderIdSchema } from "@/features/order";
import { unlimitedPassDays } from "../pass-offer";
import {
  openRenewalScenario,
  type RenewalScenario,
} from "./unlimited-renewal.test-utils";

const it = test.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL);

const scenario =
  (check: (renewal: RenewalScenario) => Promise<void>) => async () => {
    const renewal = await openRenewalScenario();
    try {
      await check(renewal);
    } finally {
      await renewal.close();
    }
  };

const activePasses = async (renewal: RenewalScenario) =>
  (await renewal.passes()).filter(({ status }) => status === "active");

it(
  "turning renewal off on the first pass stops it for every following pass",
  scenario(async (renewal) => {
    const { source, midnight } = renewal;
    const renewalOn = source.validUntil;
    await renewal.remind(renewalOn);
    await renewal.tick(midnight(renewalOn));
    const [, second] = await activePasses(renewal);
    expect(second?.validFrom).toBe(renewalOn);
    expect(renewal.charges).toHaveLength(1);

    expect(await renewal.stop(source.id)).toBe("cancelled");
    if (!second) throw new Error("Missing renewed pass");
    expect((await renewal.renewals()).get(second.id)).toMatchObject({
      status: "cancelled",
      reason: "customer",
    });
    await renewal.remind(second.validUntil);
    await renewal.tick(midnight(second.validUntil));
    await renewal.tick(midnight(second.validUntil, { hours: 7 }));
    expect(renewal.charges).toHaveLength(1);
    expect(await activePasses(renewal)).toHaveLength(2);
  })
);

it(
  "renews after Dotypos comes back during the night",
  scenario(async (renewal) => {
    const { source, midnight, world } = renewal;
    const renewalOn = source.validUntil;
    await renewal.remind(renewalOn);
    world.dotyposDown = true;
    await renewal.tick(midnight(renewalOn));
    await renewal.tick(midnight(renewalOn, { minutes: 15 }));
    expect((await renewal.renewals()).get(source.id)?.status).toBe("pending");

    world.dotyposDown = false;
    await renewal.tick(midnight(renewalOn, { minutes: 30 }));
    expect(renewal.charges).toHaveLength(1);
    expect(await activePasses(renewal)).toHaveLength(2);
  })
);

it(
  "charges once for an order whose bookings were interrupted",
  scenario(async (renewal) => {
    const { source, midnight, world } = renewal;
    const renewalOn = source.validUntil;
    await renewal.remind(renewalOn);
    world.bookingsBeforeFailure = 12;
    await renewal.tick(midnight(renewalOn));
    expect(renewal.charges).toHaveLength(0);

    world.bookingsBeforeFailure = undefined;
    for (const minutes of [15, 30, 45, 60, 75])
      await renewal.tick(midnight(renewalOn, { minutes }));
    expect(renewal.charges).toHaveLength(1);
    expect(await activePasses(renewal)).toHaveLength(2);
  })
);

/** The emails about missed renewals, by who they go to. */
const failureEmails = ({ sent }: RenewalScenario) => {
  const tagged = (tag: string) =>
    sent.filter(({ tags }) => tags?.includes(tag)).length;
  return {
    customer: tagged("unlimited_renewal_payment_failure"),
    staff: tagged("workspace-unlimited-pass-not-renewed"),
  };
};

/** Every scheduler run from midnight until after the renewal window. */
const passNight = async (
  { tick, reconcile, midnight, source }: RenewalScenario,
  fromMinute = 0
) => {
  for (let minutes = fromMinute; minutes <= 390; minutes += 15) {
    const instant = midnight(source.validUntil, { minutes });
    await tick(instant);
    await reconcile(instant);
  }
};

it(
  "keeps renewing under one agreement, one charge a period",
  scenario(async (renewal) => {
    for (const period of [1, 2, 3]) {
      const current = (await activePasses(renewal)).at(-1);
      if (!current) throw new Error("Missing current pass");
      expect((await renewal.renewals()).get(current.id)).toMatchObject({
        status: "pending",
        canChangeCard: true,
        nextRenewalOn: current.validUntil,
      });
      await renewal.remind(current.validUntil);
      await renewal.tick(renewal.midnight(current.validUntil));
      expect(renewal.charges).toHaveLength(period);
      expect((await renewal.renewals()).size).toBe(1);
    }
    expect(await activePasses(renewal)).toHaveLength(4);
  })
);

it(
  "shows the renewal under way until the charge is settled",
  scenario(async (renewal) => {
    const { source, midnight, world } = renewal;
    await renewal.remind(source.validUntil);
    world.nexi = "unreachable";
    await renewal.tick(midnight(source.validUntil));
    await renewal.tick(midnight(source.validUntil, { hours: 9 }));
    const shown = (await renewal.renewals()).get(source.id);
    expect(shown).toMatchObject({ status: "pending", inProgress: true });
    expect(shown?.canChangeCard).toBeUndefined();
    expect(failureEmails(renewal)).toEqual({ customer: 0, staff: 0 });

    world.nexi = "paid";
    await renewal.tick(midnight(source.validUntil, { hours: 10 }));
    expect(renewal.charges).toHaveLength(1);
    expect(await activePasses(renewal)).toHaveLength(2);
  })
);

it(
  "stops on the renewal day before the charge, and gives the desk back",
  scenario(async (renewal) => {
    const { source, midnight, world } = renewal;
    await renewal.remind(source.validUntil);
    world.bookingsBeforeFailure = 5;
    await renewal.tick(midnight(source.validUntil));
    expect(await renewal.stop(source.id)).toBe("cancelled");
    world.bookingsBeforeFailure = undefined;
    await passNight(renewal, 15);
    expect(renewal.charges).toHaveLength(0);
    expect((await renewal.renewals()).get(source.id)).toMatchObject({
      status: "cancelled",
      reason: "customer",
    });
    expect((await renewal.passes()).at(-1)).toMatchObject({
      status: "void",
      paymentState: "expired",
    });
    expect(failureEmails(renewal)).toEqual({ customer: 0, staff: 0 });
  })
);

it(
  "a stop during the charge keeps that pass and renews nothing after it",
  scenario(async (renewal) => {
    const { source, midnight, world } = renewal;
    await renewal.remind(source.validUntil);
    world.nexi = "unreachable";
    await renewal.tick(midnight(source.validUntil));
    expect(await renewal.stop(source.id)).toBe("cancelled");
    world.nexi = "paid";
    await renewal.tick(midnight(source.validUntil, { minutes: 15 }));
    const [, second] = await activePasses(renewal);
    if (!second) throw new Error("The paid pass did not activate");
    expect((await renewal.renewals()).get(second.id)).toMatchObject({
      status: "cancelled",
      reason: "customer",
    });
    await renewal.remind(second.validUntil);
    await renewal.tick(midnight(second.validUntil));
    expect(renewal.charges).toHaveLength(1);
  })
);

it(
  "a declined payment ends the agreement and tells the customer once",
  scenario(async (renewal) => {
    const { source, world } = renewal;
    await renewal.remind(source.validUntil);
    world.nexi = "declined";
    await passNight(renewal);
    expect(renewal.charges).toHaveLength(1);
    expect((await renewal.renewals()).get(source.id)).toEqual(
      expect.objectContaining({
        status: "cancelled",
        failure: "payment-failed",
      })
    );
    expect(failureEmails(renewal)).toEqual({ customer: 1, staff: 0 });
  })
);

it.each(["unknown-order", "empty"] as const)(
  "a charge that never reached Nexi (%s) ends the agreement without another",
  (nexi) =>
    scenario(async (renewal) => {
      const { source, midnight, world } = renewal;
      await renewal.remind(source.validUntil);
      world.chargeLost = true;
      world.nexi = nexi;
      await renewal.tick(midnight(source.validUntil));
      await renewal.tick(midnight(source.validUntil, { minutes: 15 }));
      expect((await renewal.renewals()).get(source.id)?.status).toBe("pending");
      await renewal.tick(midnight(source.validUntil, { minutes: 45 }));
      expect((await renewal.renewals()).get(source.id)?.failure).toBe(
        "payment-failed"
      );
      await passNight(renewal, 60);
      expect(renewal.charges).toHaveLength(1);
      expect(failureEmails(renewal)).toEqual({ customer: 1, staff: 0 });
    })()
);

it(
  "a night without Dotypos ends as not renewed and tells the customer and staff once",
  scenario(async (renewal) => {
    const { source, midnight, world } = renewal;
    await renewal.remind(source.validUntil);
    world.dotyposDown = true;
    await passNight(renewal);
    expect(renewal.charges).toHaveLength(0);
    const ended = (await renewal.renewals()).get(source.id);
    expect(ended).toMatchObject({
      status: "cancelled",
      failure: "not-renewed",
    });
    expect(ended?.reason).toBeUndefined();
    expect(failureEmails(renewal)).toEqual({ customer: 1, staff: 1 });
    const staffNotice = renewal.sent.find(({ tags }) =>
      tags?.includes("workspace-unlimited-pass-not-renewed")
    );
    expect(staffNotice?.metadata?.deploymentEnvironment).toBeString();

    world.dotyposDown = false;
    await renewal.tick(midnight(source.validUntil, { hours: 12 }));
    await renewal.tick(midnight(source.validUntil, { hours: 24 }));
    expect(renewal.charges).toHaveLength(0);
    expect(failureEmails(renewal)).toEqual({ customer: 1, staff: 1 });
  })
);

it(
  "sends the notices once mail works again",
  scenario(async (renewal) => {
    const { source, midnight, world } = renewal;
    await renewal.remind(source.validUntil);
    world.dotyposDown = true;
    world.mailDown = true;
    await passNight(renewal);
    expect(failureEmails(renewal)).toEqual({ customer: 0, staff: 0 });
    world.mailDown = false;
    await renewal.tick(midnight(source.validUntil, { hours: 8 }));
    await renewal.tick(midnight(source.validUntil, { hours: 9 }));
    expect(failureEmails(renewal)).toEqual({ customer: 1, staff: 1 });
  })
);

it(
  "charges nobody who got no reminder",
  scenario(async (renewal) => {
    await passNight(renewal);
    expect(renewal.charges).toHaveLength(0);
    expect((await renewal.renewals()).get(renewal.source.id)?.failure).toBe(
      "not-renewed"
    );
  })
);

it(
  "charges nobody while the renewal switch is off",
  scenario(async (renewal) => {
    await renewal.remind(renewal.source.validUntil);
    renewal.world.salesOpen = false;
    await passNight(renewal);
    expect(renewal.charges).toHaveLength(0);
    expect((await renewal.renewals()).get(renewal.source.id)?.failure).toBe(
      "not-renewed"
    );
  })
);

it(
  "two runs at once charge once and make one pass",
  scenario(async (renewal) => {
    const { source, midnight } = renewal;
    await renewal.remind(source.validUntil);
    const instant = midnight(source.validUntil);
    await Promise.allSettled([
      renewal.tick(instant),
      renewal.tick(instant),
      renewal.tick(instant),
    ]);
    await renewal.tick(midnight(source.validUntil, { minutes: 15 }));
    expect(renewal.charges).toHaveLength(1);
    expect(await activePasses(renewal)).toHaveLength(2);
  })
);

/** Ends a run where it stands, as a stopped server does. */
const crash = Effect.die(new Error("synthetic crash"));

it.each(["booking", "charge"] as const)(
  "a crash at the %s still ends in one charge and one pass",
  (step) =>
    scenario(async (renewal) => {
      const { source, midnight, world } = renewal;
      await renewal.remind(source.validUntil);
      let calls = 0;
      const crashing = Effect.suspend(() =>
        step === "charge" || ++calls === 7 ? crash : Effect.void
      );
      if (step === "booking") world.onBooking = crashing;
      else world.onCharge = crashing;
      await expect(
        renewal.tick(midnight(source.validUntil))
      ).rejects.toBeDefined();
      world.onBooking = undefined;
      world.onCharge = undefined;
      await passNight(renewal, 15);
      expect(renewal.charges).toHaveLength(1);
      expect(await activePasses(renewal)).toHaveLength(2);
      expect(failureEmails(renewal)).toEqual({ customer: 0, staff: 0 });
    })()
);

it(
  "names the renewed desk in the receipt",
  scenario(async (renewal) => {
    const { source, midnight } = renewal;
    await renewal.remind(source.validUntil);
    await renewal.tick(midnight(source.validUntil));
    expect(
      renewal.sent.some(({ html }) => html?.includes("Synthetic desk 7"))
    ).toBe(true);
  })
);

const readAgreements = ({ run }: RenewalScenario) =>
  run(
    Effect.flatMap(WorkspaceDatabase, ({ db }) =>
      db.select().from(unlimitedRenewalAgreements)
    )
  );

it(
  "keeps the terms the customer accepted with the switch on through every period",
  scenario(async (renewal) => {
    const { source, midnight } = renewal;
    await renewal.remind(source.validUntil);
    await renewal.tick(midnight(source.validUntil));
    const shown = listPublishedPaymentDocuments(true).find(
      ({ locale }) => locale === "en-US"
    );
    const agreements = await readAgreements(renewal);
    expect(agreements).toHaveLength(1);
    expect(agreements[0]?.termsHash).toBe(
      shown?.termsAndConditions.hash ?? "missing"
    );
  })
);

it(
  "refunds a payment found too late for its first day, and tells the customer and staff",
  scenario(async (renewal) => {
    const { source, midnight, world } = renewal;
    await renewal.remind(source.validUntil);
    world.nexi = "unreachable";
    await renewal.tick(midnight(source.validUntil));
    world.nexi = "paid";
    await renewal.tick(midnight(source.validUntil, { hours: 25 }));
    await renewal.tick(midnight(source.validUntil, { hours: 26 }));

    const attempts = await renewal.run(
      Effect.flatMap(WorkspaceDatabase, ({ db }) =>
        db.select().from(paymentAttempts)
      )
    );
    expect(
      attempts.filter(({ refundState }) => refundState === "required")
    ).toHaveLength(1);
    expect(renewal.charges).toHaveLength(1);
    expect(await activePasses(renewal)).toHaveLength(1);
    expect((await renewal.renewals()).get(source.id)?.failure).toBe(
      "not-renewed"
    );
    expect(failureEmails(renewal)).toEqual({ customer: 1, staff: 1 });
  })
);

it(
  "an end by staff shows as stopped, without the customer's name on it, and renews nothing",
  scenario(async (renewal) => {
    const { source, midnight } = renewal;
    await renewal.remind(source.validUntil);
    await renewal.run(
      Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
        transaction(
          endPassRenewal(source.id, "staff", midnight(source.validFrom))
        )
      )
    );
    const shown = (await renewal.renewals()).get(source.id);
    expect(shown?.status).toBe("cancelled");
    expect(shown?.reason ?? shown?.failure).toBeUndefined();
    await passNight(renewal);
    expect(renewal.charges).toHaveLength(0);
    expect(failureEmails(renewal)).toEqual({ customer: 0, staff: 0 });
  })
);

const refundsDue = async ({ run }: RenewalScenario) =>
  (
    await run(
      Effect.flatMap(WorkspaceDatabase, ({ db }) =>
        db.select().from(paymentAttempts)
      )
    )
  ).filter(
    ({ refundState, refundTargetValue, amountValue }) =>
      refundState === "required" && refundTargetValue === amountValue
  ).length;

/** Runs the scheduler and the reconciliation at each hour of the renewal day. */
const passHours = async (
  { tick, reconcile, midnight, source }: RenewalScenario,
  hours: readonly number[]
) => {
  for (const hour of hours) {
    await tick(midnight(source.validUntil, { hours: hour }));
    await reconcile(midnight(source.validUntil, { hours: hour, minutes: 1 }));
  }
};

/** Everyone who can end a renewal, and who is left to tell about its refund. */
const endings = {
  customer: {
    end: ({ stop, source }: RenewalScenario) => stop(source.id),
    told: { customer: 1, staff: 1 },
  },
  staff: {
    end: ({ run, source, midnight }: RenewalScenario) =>
      run(
        Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
          transaction(
            endPassRenewal(source.id, "staff", midnight(source.validUntil))
          )
        )
      ),
    told: { customer: 1, staff: 1 },
  },
  withdrawal: {
    end: ({ run, source, midnight }: RenewalScenario) =>
      run(
        Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
          transaction(
            endPassRenewal(source.id, "withdrawn", midnight(source.validUntil))
          )
        )
      ),
    told: { customer: 1, staff: 1 },
  },
  "account closure": {
    end: ({ run, accountId, source, midnight }: RenewalScenario) =>
      run(
        Effect.gen(function* () {
          const at = midnight(source.validUntil);
          const { db } = yield* WorkspaceDatabase;
          yield* db
            .update(authUser)
            .set({ deletionRequestedAt: new Date(at.epochMilliseconds) })
            .where(eq(authUser.id, accountId));
          const accounts = yield* CustomerAccountRepository;
          yield* accounts.tombstone(accountId, at);
        }).pipe(Effect.provide(CustomerAccountRepository.Default))
      ),
    told: { customer: 0, staff: 1 },
  },
};

it.each(["customer", "staff", "withdrawal", "account closure"] as const)(
  "tells of a refund due after a renewal ended by %s during its charge",
  (who) =>
    scenario(async (renewal) => {
      const { source, midnight, world } = renewal;
      await renewal.remind(source.validUntil);
      world.nexi = "unreachable";
      await renewal.tick(midnight(source.validUntil));
      const { end, told } = endings[who];
      await end(renewal);
      const [ended] = await readAgreements(renewal);

      world.nexi = "paid";
      await passHours(renewal, [25, 26, 50]);
      expect(await refundsDue(renewal)).toBe(1);
      expect(renewal.charges).toHaveLength(1);
      expect(await activePasses(renewal)).toHaveLength(1);
      expect(failureEmails(renewal)).toEqual(told);
      expect((await readAgreements(renewal))[0]?.endReason).toBe(
        ended?.endReason ?? null
      );
    })()
);

it.each(["unknown-order", "empty"] as const)(
  "refunds a written-off charge (%s) whose payment appears within the week",
  (nexi) =>
    scenario(async (renewal) => {
      const { source, midnight, world } = renewal;
      await renewal.remind(source.validUntil);
      world.nexi = nexi;
      await renewal.tick(midnight(source.validUntil));
      await renewal.tick(midnight(source.validUntil, { minutes: 45 }));
      expect((await renewal.renewals()).get(source.id)?.failure).toBe(
        "payment-failed"
      );
      await passHours(renewal, [2, 4]);
      expect(await refundsDue(renewal)).toBe(0);
      expect(failureEmails(renewal)).toEqual({ customer: 1, staff: 0 });

      // The first day still runs, so only the write-off keeps the pass away.
      world.nexi = "paid";
      await passHours(renewal, [6, 8, 24, 48]);
      expect(await refundsDue(renewal)).toBe(1);
      expect(renewal.charges).toHaveLength(1);
      expect(await activePasses(renewal)).toHaveLength(1);
      expect(failureEmails(renewal)).toEqual({ customer: 2, staff: 1 });
    })()
);

it(
  "stops asking about a written-off charge after a week",
  scenario(async (renewal) => {
    const { source, midnight, world, checks } = renewal;
    await renewal.remind(source.validUntil);
    world.nexi = "unknown-order";
    await renewal.tick(midnight(source.validUntil));
    await renewal.tick(midnight(source.validUntil, { minutes: 45 }));
    await passHours(renewal, [24]);
    await renewal.reconcile(
      midnight(source.validUntil, { hours: 24, minutes: 15 })
    );
    // One lookup an hour, whether or not Nexi answers.
    expect(checks).toHaveLength(1);
    // Also once an ordinary card would be due for its one-day follow-up.
    await passHours(renewal, [26]);
    await renewal.reconcile(
      midnight(source.validUntil, { hours: 26, minutes: 20 })
    );
    expect(checks).toHaveLength(2);
    await passHours(renewal, [6 * 24]);
    expect(checks).toHaveLength(3);
    await passHours(renewal, [7 * 24 + 1, 8 * 24]);
    expect(checks).toHaveLength(3);
  })
);

it(
  "writes off a charge without an answer after its first day, tells the customer and staff, and lets the customer buy",
  scenario(async (renewal) => {
    const { source, world, accountId } = renewal;
    const buyThatPeriod = () =>
      renewal.run(
        Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
          transaction(
            requireUnlimitedPassWindow({
              orderId: orderIdSchema.make(crypto.randomUUID()),
              holderAccountId: accountId,
              validFrom: source.validUntil,
              validUntil: Schema.decodeSync(plainDateStringSchema)(
                Temporal.PlainDate.from(source.validUntil)
                  .add({ days: 30 })
                  .toString()
              ),
            })
          ).pipe(
            Effect.as("open" as const),
            Effect.catchTag("UnlimitedPassAdmissionError", ({ reason }) =>
              Effect.succeed(reason)
            )
          )
        )
      );
    await renewal.remind(source.validUntil);
    world.nexi = "unreachable";
    await passHours(renewal, [0, 6, 12]);
    expect(await buyThatPeriod()).toBe("overlapping-pass");
    expect(failureEmails(renewal)).toEqual({ customer: 0, staff: 0 });

    await passHours(renewal, [25, 26, 48]);
    expect(await buyThatPeriod()).toBe("open");
    expect((await renewal.renewals()).get(source.id)).toMatchObject({
      status: "cancelled",
      failure: "not-renewed",
    });
    expect(failureEmails(renewal)).toEqual({ customer: 1, staff: 1 });

    world.nexi = "paid";
    await passHours(renewal, [72, 73, 96]);
    expect(await refundsDue(renewal)).toBe(1);
    expect(renewal.charges).toHaveLength(1);
    expect(await activePasses(renewal)).toHaveLength(1);
    expect(failureEmails(renewal)).toEqual({ customer: 2, staff: 2 });
  })
);

it(
  "shows a charge still under way after a stop, and tells the customer when it is declined",
  scenario(async (renewal) => {
    const { source, midnight, world } = renewal;
    await renewal.remind(source.validUntil);
    world.nexi = "unreachable";
    await renewal.tick(midnight(source.validUntil));
    await renewal.stop(source.id);
    expect((await renewal.renewals()).get(source.id)).toMatchObject({
      status: "cancelled",
      reason: "customer",
      inProgress: true,
    });

    world.nexi = "declined";
    await passHours(renewal, [1, 2]);
    const shown = (await renewal.renewals()).get(source.id);
    expect(shown).toMatchObject({ status: "cancelled", reason: "customer" });
    expect(shown?.inProgress).toBeUndefined();
    expect(failureEmails(renewal)).toEqual({ customer: 1, staff: 0 });
  })
);

it(
  "a stop during the last desk booking refuses the charge that would follow",
  scenario(async (renewal) => {
    const { source, midnight, world, run } = renewal;
    await renewal.remind(source.validUntil);
    const [agreement] = await readAgreements(renewal);
    if (!agreement) throw new Error("Missing agreement");
    let bookings = 0;
    // Another server records the stop once every earlier check has passed. Its
    // clock runs ahead, so the desk hold it ends still looks payable here and
    // only the agreement itself can refuse the charge.
    world.onBooking = Effect.promise(async () => {
      if (++bookings < unlimitedPassDays) return;
      await run(
        Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
          transaction(
            endRenewalForCustomer(
              agreement.id,
              midnight(source.validUntil, { minutes: 1 })
            )
          )
        )
      );
    });
    await renewal.tick(midnight(source.validUntil));
    expect(bookings).toBe(unlimitedPassDays);
    expect(renewal.charges).toHaveLength(0);
    world.onBooking = undefined;
    await passNight(renewal, 15);
    expect(renewal.charges).toHaveLength(0);
    expect(await activePasses(renewal)).toHaveLength(1);
  })
);

it.each([
  { back: { hours: 1 }, period: "active", told: { customer: 0, staff: 0 } },
  { back: { hours: 25 }, period: "void", told: { customer: 1, staff: 1 } },
])(
  "shows a paid charge under way after a stop until its pass is $period",
  ({ back, period, told }) =>
    scenario(async (renewal) => {
      const { source, midnight, world, sent } = renewal;
      await renewal.remind(source.validUntil);
      world.nexi = "unreachable";
      await renewal.tick(midnight(source.validUntil));
      world.nexi = "paid";
      world.dotyposDown = true;
      await renewal.tick(midnight(source.validUntil, { minutes: 15 }));
      expect((await renewal.passes())[1]).toMatchObject({
        status: "pending_payment",
        paymentState: "paid",
      });

      await renewal.stop(source.id);
      expect((await renewal.renewals()).get(source.id)).toMatchObject({
        status: "cancelled",
        reason: "customer",
        inProgress: true,
      });
      expect(JSON.stringify(sent.at(-1))).toContain(
        m.unlimitedAutoRenewalCancelledUnderWayEmailBody(
          {},
          { locale: "en-US" }
        )
      );

      world.dotyposDown = false;
      const later = midnight(source.validUntil, back);
      await renewal.tick(later);
      await renewal.reconcile(later.add({ minutes: 6 }));
      await renewal.tick(later.add({ minutes: 15 }));
      expect((await renewal.passes())[1]?.status).toBe(period);
      expect(
        (await renewal.renewals()).get(source.id)?.inProgress
      ).toBeUndefined();
      expect(failureEmails(renewal)).toEqual(told);
    })()
);

it.each([
  { nexi: "unknown-order", day: 0, hours: [0, 1, 2] },
  { nexi: "unreachable", day: 1, hours: [0, 25, 26] },
] as const)(
  "keeps a pass bought after a write-off ($nexi) and refunds the renewal charge found later",
  ({ nexi, day, hours }) =>
    scenario(async (renewal) => {
      const { source, world } = renewal;
      await renewal.remind(source.validUntil);
      world.nexi = nexi;
      await passHours(renewal, hours);
      const bought = await renewal.buy(
        plainDateStringSchema.make(
          Temporal.PlainDate.from(source.validUntil)
            .add({ days: day })
            .toString()
        )
      );

      world.nexi = "paid";
      await passHours(renewal, [28, 30, 50]);
      expect((await activePasses(renewal)).map(({ id }) => id)).toEqual([
        source.id,
        bought.id,
      ]);
      expect(await refundsDue(renewal)).toBe(1);
      expect(renewal.charges).toHaveLength(1);
    })()
);

it(
  "writes off an unconfirmed charge even when stored failure codes are renamed",
  scenario(async (renewal) => {
    await renewal.suite.pool.query(`
      create function rename_renewal_attempt_code() returns trigger language plpgsql as $$
      begin
        if new.failure_code is not null and new.failure_code not like 'renamed-%' then
          new.failure_code := 'renamed-' || md5(new.failure_code);
        end if;
        return new;
      end $$;
      create trigger zz_rename_renewal_attempt_code
        before insert or update on payment_attempts
        for each row execute function rename_renewal_attempt_code();
    `);
    const { source, world } = renewal;
    await renewal.remind(source.validUntil);
    world.nexi = "unreachable";
    await passHours(renewal, [0, 25, 26]);
    expect((await renewal.renewals()).get(source.id)).toMatchObject({
      status: "cancelled",
      failure: "not-renewed",
    });
    expect(failureEmails(renewal)).toEqual({ customer: 1, staff: 1 });
    const { rows } = await renewal.suite.pool.query(
      "select failure_code from payment_attempts where failure_code is not null"
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(
      rows.every(({ failure_code }) =>
        String(failure_code).startsWith("renamed-")
      )
    ).toBe(true);

    // Repeating settlement without the unconfirmed flag must not queue a second
    // customer notice for the already-voided renewal order.
    const [agreement] = await readAgreements(renewal);
    if (!agreement?.renewalOrderId)
      throw new Error("Missing written-off renewal order");
    await renewal.run(settlePassPurchase(agreement.renewalOrderId));
    const notices = await renewal.run(
      Effect.flatMap(WorkspaceDatabase, ({ db }) =>
        db
          .select({ kind: unlimitedRenewalNotices.kind })
          .from(unlimitedRenewalNotices)
          .where(eq(unlimitedRenewalNotices.agreementId, agreement.id))
      )
    );
    expect(
      notices
        .map(({ kind }) => kind)
        .filter((kind) => kind !== "reminder")
        .toSorted()
    ).toEqual(["customer-unconfirmed", "staff-unconfirmed"]);
  })
);

it(
  "abandons an interrupted renewal order immediately when a day hold is ambiguous",
  scenario(async (renewal) => {
    const { source, midnight, world, run } = renewal;
    const renewalOn = source.validUntil;
    await renewal.remind(renewalOn);
    world.bookingsBeforeFailure = 5;
    await renewal.tick(midnight(renewalOn));
    const [interrupted] = await readAgreements(renewal);
    const interruptedOrderId = interrupted?.renewalOrderId;
    if (!interruptedOrderId) throw new Error("Missing interrupted order");

    // Reset the failed day back to creating_hold and mark one creating_hold day
    // ambiguous with a renamed failure code, well before the 30-minute hold
    // deadline, so only `holdOutcome !== "ambiguous"` can abandon this order
    // immediately.
    await run(
      Effect.flatMap(WorkspaceDatabase, ({ db }) =>
        Effect.gen(function* () {
          yield* db
            .update(workspaceReservations)
            .set({
              reservationState: "creating_hold",
              reservationHoldExpiredAt: null,
              holdOutcome: null,
              failureCode: null,
            })
            .where(
              and(
                eq(workspaceReservations.passId, interruptedOrderId),
                eq(workspaceReservations.reservationState, "hold_expired")
              )
            );
          const days = yield* db
            .select({
              id: workspaceReservations.id,
              reservationState: workspaceReservations.reservationState,
            })
            .from(workspaceReservations)
            .where(eq(workspaceReservations.passId, interruptedOrderId));
          expect(
            days.every(
              ({ reservationState }) =>
                reservationState === "held" ||
                reservationState === "creating_hold"
            )
          ).toBe(true);
          const ambiguousDay = days.find(
            ({ reservationState }) => reservationState === "creating_hold"
          );
          if (!ambiguousDay) throw new Error("Missing creating_hold day");
          yield* db
            .update(workspaceReservations)
            .set({
              holdOutcome: "ambiguous",
              failureCode: "renamed-ambiguous-hold",
            })
            .where(eq(workspaceReservations.id, ambiguousDay.id));
        })
      )
    );

    world.bookingsBeforeFailure = undefined;
    await renewal.tick(midnight(renewalOn, { minutes: 15 }));
    expect(renewal.charges).toHaveLength(1);
    const active = await activePasses(renewal);
    expect(active).toHaveLength(2);
    expect(active[1]?.id).not.toBe(interruptedOrderId);
    const [abandoned] = await run(
      Effect.flatMap(WorkspaceDatabase, ({ db }) =>
        db
          .select({ status: passPurchases.status })
          .from(passPurchases)
          .where(eq(passPurchases.id, interruptedOrderId))
      )
    );
    expect(abandoned?.status).toBe("void");
  })
);

it(
  "releases an uncharged renewal order from its agreement even if the purchase was already voided",
  scenario(async (renewal) => {
    const { source, midnight, world, run } = renewal;
    const renewalOn = source.validUntil;
    await renewal.remind(renewalOn);
    world.bookingsBeforeFailure = 5;
    await renewal.tick(midnight(renewalOn));
    const [interrupted] = await readAgreements(renewal);
    const interruptedOrderId = interrupted?.renewalOrderId;
    if (!interruptedOrderId) throw new Error("Missing interrupted order");

    // Simulate the purchase already being void while the order is still uncharged.
    await run(
      Effect.flatMap(WorkspaceDatabase, ({ db }) =>
        db
          .update(passPurchases)
          .set({ status: "void" })
          .where(eq(passPurchases.id, interruptedOrderId))
      )
    );

    world.bookingsBeforeFailure = undefined;
    await passNight(renewal, 15);
    const [finalAgreement] = await readAgreements(renewal);
    expect(finalAgreement?.renewalOrderId).toBeNull();
    expect(finalAgreement?.endReason).toBeNull();
    expect(renewal.charges).toHaveLength(1);
    expect(await activePasses(renewal)).toHaveLength(2);
  })
);

it(
  "keeps customer checkout from picking up, continuing, repricing, or voiding an interrupted renewal order",
  scenario(async (renewal) => {
    const { source, midnight, world, run, accountId, email } = renewal;
    const session = {
      accountId,
      email,
      displayName: "Synthetic Buyer",
      localePreference: "en-US" as const,
      verifiedSignInAt: Temporal.Instant.from("2034-01-01T10:00:00Z"),
    };
    const buyerLayers = Layer.mergeAll(
      Layer.mock(CurrentCustomerAccount, {
        requireActive: Effect.succeed(session),
        peek: Effect.succeed({
          kind: "linked" as const,
          session,
          account: {
            accountId,
            dotyposCustomerId: DotyposCustomerIdSchema.make("901234"),
          },
          reviewMarker: "absent" as const,
        }),
      }),
      CoworkPassesReleaseGate.fromDecision(true),
      CoworkUnlimitedAutoRenewalReleaseGate.fromDecision(true)
    );

    const renewalOn = source.validUntil;
    await renewal.remind(renewalOn);
    world.bookingsBeforeFailure = 5;
    await renewal.tick(midnight(renewalOn));
    const [afterInterrupt] = await readAgreements(renewal);
    const renewalOrderId = afterInterrupt?.renewalOrderId;
    if (!renewalOrderId) throw new Error("Missing interrupted renewal order");

    // At 00:05 the renewal is running: Renew reports in-progress, held passes
    // flag autoRenewalInProgress, pending manual renewal is empty, checkout
    // continuations redirect to status, and status reports pending (not_started
    // would offer a broken Continue link).
    const checkAt = midnight(renewalOn, { minutes: 5 });
    renewal.at(checkAt);
    expect(
      await run(findPendingUnlimitedRenewal(source.id, accountId, checkAt))
    ).toBeUndefined();
    expect(
      await run(
        readUnlimitedCheckoutRenewal(source.id, true).pipe(
          Effect.provide(buyerLayers)
        )
      )
    ).toEqual({ kind: "in-progress" });
    const held = await run(listHeldUnlimitedPasses(accountId));
    expect(
      held.find(({ orderId }) => orderId === source.id)?.autoRenewalInProgress
    ).toBe(true);
    for (const mode of ["draft", "submitted", "payment"] as const) {
      expect(
        await run(
          loadUnlimitedCheckoutContinuation(renewalOrderId, mode).pipe(
            Effect.provide(buyerLayers)
          )
        )
      ).toEqual({ kind: "status", locale: source.locale });
    }
    expect(
      await run(
        loadEntryPackStatus(renewalOrderId, "buyer").pipe(
          Effect.provide(buyerLayers)
        )
      )
    ).toMatchObject({ orderId: renewalOrderId, status: "pending" });

    // Even after holds expire at 00:31, customer checkout must refuse to
    // continue, reprice, or start a second renewal for the same pass.
    world.bookingsBeforeFailure = undefined;
    renewal.at(midnight(renewalOn, { minutes: 31 }));
    const directContinue = await run(
      beginUnlimitedPassPurchase({
        orderId: renewalOrderId,
        locale: source.locale,
        selection: { tier: "reserved-desk", startDate: renewalOn },
        renewsPassId: source.id,
        autoRenew: true,
      }).pipe(Effect.provide(buyerLayers))
    );
    expect(directContinue.outcome._tag).toBe("Failure");
    if (directContinue.outcome._tag === "Failure") {
      expect(directContinue.outcome.failure).toMatchObject({
        _tag: "EntryPackPurchaseError",
        reason: "payment-in-progress",
        orderId: renewalOrderId,
      });
    }

    const staleTabContinue = await run(
      beginUnlimitedPassPurchase({
        orderId: orderIdSchema.make(crypto.randomUUID()),
        locale: source.locale,
        selection: { tier: "reserved-desk", startDate: renewalOn },
        renewsPassId: source.id,
      }).pipe(Effect.provide(buyerLayers))
    );
    expect(staleTabContinue.outcome._tag).toBe("Failure");
    if (staleTabContinue.outcome._tag === "Failure") {
      expect(staleTabContinue.outcome.failure).toMatchObject({
        _tag: "EntryPackPurchaseError",
        reason: "payment-in-progress",
      });
    }

    expect(
      await run(
        Effect.flip(
          repriceEntryPackPurchase({
            orderId: renewalOrderId,
            productKind: "unlimited",
            displayedPriceFingerprint: "stale",
          }).pipe(Effect.provide(buyerLayers))
        )
      )
    ).toMatchObject({
      _tag: "EntryPackPurchaseError",
      reason: "payment-in-progress",
    });

    // Order R was never voided by customer checkout.
    const [orderRow] = await run(
      Effect.flatMap(WorkspaceDatabase, ({ db }) =>
        db
          .select({
            status: passPurchases.status,
            paymentState: orders.paymentState,
          })
          .from(passPurchases)
          .innerJoin(orders, eq(orders.id, passPurchases.id))
          .where(eq(passPurchases.id, renewalOrderId))
      )
    );
    expect(orderRow).toEqual({
      status: "pending_payment",
      paymentState: "not_started",
    });

    // The rest of the healthy night recovers cleanly with one charge and two active passes.
    await passNight(renewal, 45);
    const [finalAgreement] = await readAgreements(renewal);
    expect(finalAgreement?.renewalOrderId).toBeNull();
    expect(finalAgreement?.endReason).toBeNull();
    expect(renewal.charges).toHaveLength(1);
    expect(await activePasses(renewal)).toHaveLength(2);
  })
);

it(
  "records unlinked pass payment statistics for scheduled renewals on paid and declined outcomes",
  scenario(async (renewal) => {
    const { source, midnight, world } = renewal;
    await renewal.remind(source.validUntil);
    await renewal.tick(midnight(source.validUntil));
    expect(renewal.analytics.messages.map(({ event }) => event)).toEqual([
      "payment completed",
    ]);
    expect(renewal.analytics.messages[0]?.properties).toMatchObject({
      $process_person_profile: false,
      currency: "CZK",
      provider: "nexi",
    });

    const [, second] = await activePasses(renewal);
    if (!second) throw new Error("Missing renewed pass");
    await renewal.remind(second.validUntil);
    world.nexi = "declined";
    await renewal.tick(midnight(second.validUntil));
    expect(renewal.analytics.messages.map(({ event }) => event)).toEqual([
      "payment completed",
      "payment failed",
    ]);
    expect(renewal.analytics.messages[1]?.properties).toMatchObject({
      $process_person_profile: false,
      failure_reason: "nexi_payment_failed",
      currency: "CZK",
      provider: "nexi",
    });
  })
);
