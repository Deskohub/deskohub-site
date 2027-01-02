import { afterAll, describe, expect, test } from "bun:test";
import { noRecoveryNeeded } from "@deskohub/workspace-backend/db/recovery-need";
import { nextPaidFulfillment } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { nexiAnswering } from "@deskohub/workspace-backend/features/checkout/backend/payment/nexi-order-answers.test-utils";
import { nextPaymentRefunds } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-refund.repository";
import { nextReservationHolds } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { nextInviteeNotices } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitee-notice-worker";
import { nextWithdrawals } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.repository";
import { nextPostHogDeliveries } from "@deskohub/workspace-backend/shared/backend/email/posthog-email-deliveries.repository";
import { wakeBucket } from "@deskohub/workspace-backend/shared/backend/queue/recovery-wake";
import {
  nextLatePayments,
  nextPassWork,
} from "@deskohub/workspace-backend/workers/recovery-needs";
import { Effect, Layer } from "effect";
import { PaymentProvidersFromNexi } from "@/features/checkout/backend/payment/payment-providers";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";

const database = await createWorkspacePostgresSuiteDatabase("wake_needs");
afterAll(() => database?.close());

describe.skipIf(!database)("recovery deadlines", () => {
  if (!database) return;
  const { db, pool, layer } = database;
  const now = Temporal.Instant.from("2026-12-01T10:00:00Z");
  const at = (minutes: number) => now.add({ minutes }).epochMilliseconds;
  const services = Layer.merge(
    layer,
    PaymentProvidersFromNexi.pipe(
      Layer.provide(nexiAnswering(() => "declined"))
    )
  );
  const read = (job: typeof nextLatePayments, time = now) =>
    Effect.runPromise(job(time).pipe(Effect.provide(services)));
  const jobs = [
    nextPaidFulfillment,
    nextPaymentRefunds,
    nextReservationHolds,
    nextInviteeNotices,
    nextWithdrawals,
    nextPostHogDeliveries,
    nextLatePayments,
    nextPassWork,
  ];
  test("every job can stop, even with no provider calls", async () => {
    for (const job of jobs) expect(await read(job)).toEqual(noRecoveryNeeded);
  });
  test("an ended pass notification can bypass a completed claim but waits for a live one", async () => {
    await pool.query(
      `with purchased as (insert into orders (kind,dotypos_customer_id,payment_state,fulfillment_state,created_at,updated_at)
      values ('pass-purchase','test','failed','not_started',$1,$1) returning id)
      insert into payment_attempts (id,order_id,provider,provider_order_id,security_token,state,failure_code,last_provider_status,amount_value,amount_exponent,currency,created_at,updated_at,refund_checked_at,ended_checked_at)
      select 'pass',id,'nexi','pass-order','test','failed','test','workspace_money_not_captured',500,2,'CZK',$1,$1,$1,$1 from purchased`,
      [now.toString()]
    );
    await pool.query(
      `insert into webhook_events (provider,provider_event_id,provider_order_id,state,received_at) values ('nexi','pass-retry','pass-order','received',$1)`,
      [now.add({ minutes: 1 }).toString()]
    );
    expect((await read(nextPassWork)).due).toBe(at(3));
    await pool.query(
      "update payment_attempts set refund_checked_at=$1 where id='pass'",
      [now.add({ minutes: 3 }).toString()]
    );
    expect((await read(nextPassWork, now.add({ minutes: 3 }))).due).toBe(at(8));
    await pool.query(
      "update payment_attempts set ended_checked_at=refund_checked_at where id='pass'"
    );
    expect(await read(nextPassWork)).toEqual(noRecoveryNeeded);
  });
  test("an old unanswered notification cannot age out a new failed one", async () => {
    const later = now.add({ hours: 26 });
    const held = await Effect.runPromise(
      workspaceFixtures(db).reservation({
        stage: { reservation: "cancelled", payment: "failed" },
        at: now,
      })
    );
    await pool.query(
      `with purchased as (insert into orders (kind,dotypos_customer_id,payment_state,fulfillment_state,created_at,updated_at)
      values ('pass-purchase','test','failed','not_started',$2,$2) returning id),
      ended as (select id order_id, null::uuid reservation_id, 'two-pass' name from purchased union all select null, $1::uuid, 'two-card')
      insert into payment_attempts (id,order_id,workspace_reservation_id,provider,provider_order_id,security_token,state,failure_code,last_provider_status,amount_value,amount_exponent,currency,created_at,updated_at,refund_checked_at,ended_checked_at)
      select name,order_id,reservation_id,'nexi',name,'test','failed','test','workspace_money_not_captured',500,2,'CZK',$2,$2,$3,$2 from ended`,
      [held.id, now.toString(), later.toString()]
    );
    const notify = (received: Temporal.Instant) =>
      pool.query(
        `insert into webhook_events (provider,provider_event_id,provider_order_id,state,received_at)
        select 'nexi',name||$1,name,'received',$1::timestamptz from unnest(array['two-pass','two-card']) name`,
        [received.toString()]
      );
    await notify(now.add({ minutes: 1 }));
    for (const job of [nextPassWork, nextLatePayments])
      expect(await read(job, later)).toMatchObject({ due: null, agedOut: 1 });
    await notify(later.subtract({ minutes: 3 }));
    for (const job of [nextPassWork, nextLatePayments])
      expect(await read(job, later)).toMatchObject({
        due: later.add({ minutes: 5 }).epochMilliseconds,
        agedOut: 0,
      });
    // A payment still open after a day gets the same second chance.
    await pool.query(
      `update orders set payment_state='pending', active_payment_attempt_id='two-pass', updated_at=$1
      where id=(select order_id from payment_attempts where id='two-pass')`,
      [later.toString()]
    );
    await pool.query(
      "update payment_attempts set state='pending', failure_code=null, last_provider_status=null where id='two-pass'"
    );
    expect(await read(nextPassWork, later)).toMatchObject({ agedOut: 0 });
    expect((await read(nextPassWork, later)).due).toBeGreaterThan(
      later.epochMilliseconds
    );
    await pool.query(
      "delete from webhook_events where provider_order_id like 'two-%'"
    );
    await pool.query("delete from payment_attempts where id like 'two-%'");
  });
  test("paid, held, late, refund, pass and email work survive the gap after commit", async () => {
    const fixtures = workspaceFixtures(db);
    const paid = await Effect.runPromise(
      fixtures.reservation({
        stage: { reservation: "held", payment: "paid" },
        at: now,
        overrides: { updatedAt: now },
      })
    );
    const held = await Effect.runPromise(
      fixtures.reservation({
        stage: { reservation: "held", payment: "pending" },
        at: now,
      })
    );
    expect((await read(nextPaidFulfillment)).due).toBe(at(5));
    expect((await read(nextReservationHolds)).due).toBe(at(60));
    await pool.query(
      `insert into payment_attempts (id,workspace_reservation_id,provider,provider_order_id,security_token,state,amount_value,amount_exponent,currency,created_at,updated_at)
      values ('open',$1,'nexi','open-order','test','pending',500,2,'CZK',$3,$3),('paid',$2,'nexi','paid-order','test','paid',500,2,'CZK',$3,$3)`,
      [held.id, paid.id, now.toString()]
    );
    expect((await read(nextLatePayments)).due).toBe(at(70));
    expect(await read(nextPaymentRefunds)).toEqual(noRecoveryNeeded);
    await pool.query(
      "update payment_attempts set refund_state='required', refund_checked_at=$1 where id='paid'",
      [now.toString()]
    );
    expect((await read(nextPaymentRefunds)).due).toBe(at(360));
    await pool.query(
      "update payment_attempts set state='failed', failure_code='declined' where id='open'"
    );
    expect(await read(nextLatePayments)).toEqual(noRecoveryNeeded);
    await pool.query(
      `insert into webhook_events (provider,provider_event_id,provider_order_id,state,received_at)
      values ('nexi','retry','open-order','received',$1)`,
      [now.add({ hours: 48 }).toString()]
    );
    expect((await read(nextLatePayments, now.add({ hours: 48 }))).due).toBe(
      at(48 * 60 + 2)
    );
    expect(await read(nextLatePayments, now.add({ hours: 240 }))).toEqual(
      noRecoveryNeeded
    );
    await pool.query(
      "update payment_attempts set last_provider_status='workspace_money_not_captured',refund_checked_at=$1,ended_checked_at=$1 where id='open'",
      [now.add({ hours: 47, minutes: 59 }).toString()]
    );
    // A failed notification may report that the held money was captured.
    expect((await read(nextLatePayments, now.add({ hours: 48 }))).due).toBe(
      at(48 * 60 + 2)
    );
    await pool.query(
      "update payment_attempts set ended_checked_at=$1 where id='open'",
      [now.add({ hours: 49 }).toString()]
    );
    // Held money alone waits for a sweep.
    expect(await read(nextLatePayments, now.add({ hours: 49 }))).toEqual(
      noRecoveryNeeded
    );
    await pool.query(
      "update payment_attempts set last_provider_status=null where id='open'"
    );
    expect(await read(nextLatePayments, now.add({ hours: 49 }))).toEqual(
      noRecoveryNeeded
    );
    await pool.query(
      `insert into late_payment_recoveries (payment_attempt_id,workspace_reservation_id,state,original_dotypos_reservation_id,verified_paid_at,created_at,updated_at)
      values ('open',$1,'pending','test',$2,$2,$2)`,
      [held.id, now.toString()]
    );
    expect((await read(nextLatePayments)).due).toBe(at(2));
    await pool.query(
      "update late_payment_recoveries set state='processing', claimed_at=$1",
      [now.toString()]
    );
    expect((await read(nextLatePayments)).due).toBe(at(6));
    await pool.query(
      `insert into orders (kind,dotypos_customer_id,payment_state,fulfillment_state,paid_at,created_at,updated_at)
      values ('pass-purchase','test','paid','awaiting_delivery',$1,$1,$1)`,
      [now.toString()]
    );
    expect((await read(nextPassWork)).due).toBe(at(5));
    // Allow a minute for the sweep and the rest of the minute for bucketing.
    const claimed = now.add({ minutes: 5, seconds: 1 });
    await pool.query(
      "update orders set updated_at=$1 where kind='pass-purchase'",
      [claimed.toString()]
    );
    const retry = (await read(nextPassWork, claimed)).due;
    expect(
      wakeBucket(claimed.epochMilliseconds, retry ?? Infinity)
    ).toBeLessThanOrEqual(claimed.add({ minutes: 15 }).epochMilliseconds);
    for (const job of [
      nextPaidFulfillment,
      nextPassWork,
      nextLatePayments,
      nextPaymentRefunds,
    ]) {
      const start = now.add({ hours: 7, seconds: 1 });
      const afterSweep = start.add({ minutes: 1 });
      const due = (await read(job, afterSweep)).due;
      expect(due).toBeGreaterThan(afterSweep.epochMilliseconds);
      expect(
        wakeBucket(afterSweep.epochMilliseconds, due ?? Infinity)
      ).toBeLessThanOrEqual(start.add({ minutes: 15 }).epochMilliseconds);
      expect(await read(job, now.add({ hours: 25 }))).toMatchObject({
        due: null,
        agedOut: 1,
      });
    }
    await pool.query(
      `insert into contract_withdrawals (contract_kind,contract_id,customer_account_id,locale,contract_label,submitted_at,period_ends_at,paid_amount_value,refund_amount_value,amount_exponent,currency,settlement_claimed_at,next_settlement_at)
      values ('reservation',$1,$2,'en-US','example',$3,$3,0,0,2,'CZK',$3,$3)`,
      [held.id, held.authorAccountId, now.toString()]
    );
    expect((await read(nextWithdrawals)).due).toBe(at(10));
    expect(await read(nextWithdrawals, now.add({ hours: 24 }))).toEqual({
      due: null,
      outstanding: 1,
      agedOut: 1,
    });
    await pool.query(
      `with guest as (insert into reservation_invitees (workspace_reservation_id,position,customer_account_id,retain_until)
      values ($1,0,$2,$3) returning id)
      insert into reservation_invitee_notices (invitee_id,kind,occurred_at,next_attempt_at)
      select guest.id,'invitation',$3::timestamptz+n*interval '1 second',$3::timestamptz+case when n=30 then interval '3 minutes' else interval '-1 minute' end from guest,generate_series(1,30) n`,
      [paid.id, paid.authorAccountId, now.toString()]
    );
    expect(await read(nextInviteeNotices, now.add({ hours: 25 }))).toEqual({
      due: null,
      outstanding: 30,
      agedOut: 30,
    });
    expect(await read(nextInviteeNotices)).toMatchObject({
      outstanding: 30,
      due: at(3),
    });
    await pool.query(
      `insert into posthog_email_deliveries (message_id,tags,sent_at,next_poll_at,last_polled_at) values ('test','{}',$1,$1,$1)`,
      [now.toString()]
    );
    expect((await read(nextPostHogDeliveries)).due).toBe(
      now.epochMilliseconds + 30000
    );
    for (const hours of [3, 5, 720]) {
      expect(await read(nextPostHogDeliveries, now.add({ hours }))).toEqual(
        noRecoveryNeeded
      );
    }
    await pool.query(
      "update posthog_email_deliveries set next_poll_at=sent_at+interval '3 hours'"
    );
    expect(await read(nextPostHogDeliveries)).toEqual(noRecoveryNeeded);
    await pool.query("update posthog_email_deliveries set settled_at=$1", [
      now.toString(),
    ]);
    expect(await read(nextPostHogDeliveries)).toEqual(noRecoveryNeeded);
  });
});
