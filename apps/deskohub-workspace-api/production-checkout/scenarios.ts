/**
 * Drives checkouts through the running production services and writes down,
 * for each one, what the customer was told, what the database and the
 * providers hold afterwards, and which follow-ups ran.
 * `production-checkout.test.ts` starts it and holds what to expect.
 */
import "../src/temporal";
import { createHash, randomBytes } from "node:crypto";
import { services, workers } from "./addresses";
import {
  app,
  type Customer,
  database,
  type OrderAnswer,
  type Surface,
  signedInCustomer,
  website,
} from "./customers";
import {
  analytics,
  dotypos,
  emails,
  nexi,
  queue,
  runScheduledJob,
  startProviders,
  unexpectedRequests,
} from "./providers";

const fulfillment = "workspace-paid-fulfillment";
const holdCleanup = "workspace-reservation-hold-cleanup";
const lateRecovery = "workspace-late-payment-recovery";

const pause = (milliseconds: number) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

/** Posts a notification to the webhooks service as Nexi does. */
const notify = async (notification: unknown, path = "/webhooks/nexi") => {
  const response = await fetch(`${services.webhooks}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(notification),
  });
  await response.arrayBuffer();
  return response.status;
};

const orderOf = async (payment: string) => {
  const { rows } = await database.query(
    "select order_id from payment_attempts where provider_order_id = $1",
    [payment]
  );
  return String(rows[0].order_id);
};

/** What a call answered, or that the website or app gave up on it. */
const orTimeout = (call: Promise<OrderAnswer>) =>
  call.catch((error: unknown) => {
    if (String(error).includes("TimeoutError")) return "timed out";
    throw error;
  });

/**
 * Moves the order three hours into the past, so its deadlines have passed and
 * the scheduled jobs no longer leave it to a follow-up under way.
 */
const letTimePass = async (orderId: string) => {
  await database.query(
    `update workspace_reservations set
       reservation_hold_expires_at = reservation_hold_expires_at - interval '3 hours',
       reservation_created_at = reservation_created_at - interval '3 hours',
       paid_at = paid_at - interval '3 hours',
       created_at = created_at - interval '3 hours',
       updated_at = updated_at - interval '3 hours'
     where id = $1`,
    [orderId]
  );
  await database.query(
    `update orders set
       paid_at = paid_at - interval '3 hours',
       created_at = created_at - interval '3 hours'
     where id = $1`,
    [orderId]
  );
  await database.query(
    `update payment_attempts set
       created_at = created_at - interval '3 hours',
       updated_at = updated_at - interval '3 hours',
       provider_order_created_at = provider_order_created_at - interval '3 hours'
     where order_id = $1`,
    [orderId]
  );
};

interface Records {
  /** The order and its payments, which analytics events name. */
  readonly subjects: readonly string[];
  readonly payments: readonly string[];
  readonly reservation?: string;
  readonly spots: readonly string[];
  readonly followUps: readonly string[];
  readonly emails: number;
}

const recordsOf = async (
  customer: Customer,
  orderId: string
): Promise<Records> => {
  await queue.settled();
  const [attempts, reservations] = await Promise.all([
    database.query(
      "select id, state, refund_state from payment_attempts where order_id = $1 order by created_at",
      [orderId]
    ),
    database.query(
      "select reservation_state, payment_state, fulfillment_state from workspace_reservations where id = $1",
      [orderId]
    ),
  ]);
  const [reservation] = reservations.rows;
  const subjects = [orderId, ...attempts.rows.map(({ id }) => String(id))];
  return {
    payments: attempts.rows.map(({ state, refund_state }) =>
      refund_state ? `${state}/${refund_state}` : String(state)
    ),
    ...(reservation && {
      reservation: `${reservation.reservation_state}/${reservation.payment_state}/${reservation.fulfillment_state}`,
    }),
    spots: dotypos
      .reservationsOf(customer.dotyposId)
      .map(({ status }) => String(status)),
    followUps: [fulfillment, lateRecovery].flatMap((topic) =>
      queue
        .tasks(topic)
        .filter(({ payload }) =>
          subjects.some((id) => JSON.stringify(payload).includes(id))
        )
        .map(({ statuses }) => `${topic}: ${statuses.join(",")}`)
    ),
    emails: emails.to(customer.email).length,
    subjects,
  };
};

export interface Observation {
  readonly answers: Readonly<Record<string, unknown>>;
  readonly records: Records;
}

type Checkout = {
  readonly name: string;
  readonly startedAt: number;
  readonly endedAt: number;
} & (Observation | { readonly failure: string });

/** What a run writes to its output for the test to read. */
export interface Findings {
  readonly checkouts: readonly (Checkout & {
    /** The names of the events about the order. */
    readonly analytics?: readonly string[];
  })[];
  readonly unexpectedRequests: readonly string[];
}

type Scenario = (surface: Surface) => Promise<Observation>;

let nextDay = 0;
/** A weekday of its own for each booking, a few weeks ahead. */
const bookingDate = () => {
  const day = new Date(Date.now() + 14 * 24 * 3600 * 1000);
  day.setUTCDate(day.getUTCDate() + nextDay);
  nextDay += 1;
  if (day.getUTCDay() === 0 || day.getUTCDay() === 6) return bookingDate();
  return day.toISOString().slice(0, 10);
};

const startBooking = async (surface: Surface) => {
  const customer = await signedInCustomer();
  const payment = await surface.book(customer, bookingDate());
  const orderId = await orderOf(payment);
  return {
    customer,
    payment,
    orderId,
    returns: (outcome: "success" | "cancelled" | "unknown" = "success") =>
      surface.bookingStatus(customer, orderId, outcome),
    records: () => recordsOf(customer, orderId),
  };
};

const randomHex = (length: number) =>
  randomBytes(length).toString("hex").slice(0, length);

/** A card the customer verified at Nexi, which Workspace hasn't heard of yet. */
const startSavedCard = async (customer: Customer) => {
  const card = {
    orderId: `dhcard${randomHex(12)}`,
    customerReference: `dh${randomHex(25)}`,
    contractId: `dh${randomHex(12)}`,
    securityToken: randomHex(32),
  };
  await database.query(
    `insert into customer_card_enrollments
       (customer_account_id, order_id, provider_customer_id, provider_contract_id, security_token_digest)
     values ($1, $2, $3, $4, $5)`,
    [
      customer.accountId,
      card.orderId,
      card.customerReference,
      card.contractId,
      createHash("sha256").update(card.securityToken).digest("hex"),
    ]
  );
  const notification = nexi.notification(nexi.verifyCard(card));
  return {
    orderId: card.orderId,
    notification,
    notify: (body: unknown = notification) =>
      notify(body, "/webhooks/nexi/cards"),
    /** The enrollment's state, and the cards the account holds. */
    saved: async () => {
      const [enrollments, contracts] = await Promise.all([
        database.query(
          "select state from customer_card_enrollments where order_id = $1",
          [card.orderId]
        ),
        database.query(
          "select state, display_circuit, display_suffix from customer_card_contracts where customer_account_id = $1",
          [customer.accountId]
        ),
      ]);
      return [
        ...enrollments.rows.map(({ state }) => String(state)),
        ...contracts.rows.map((row) =>
          [row.state, row.display_circuit, row.display_suffix].join(" ")
        ),
      ];
    },
  };
};

/** Runs what the queue scheduled for the hold's end, then its sweep. */
const endHold = async (orderId: string) => {
  await letTimePass(orderId);
  const held = queue
    .tasks(holdCleanup)
    .filter(({ payload }) => JSON.stringify(payload).includes(orderId));
  for (const task of held) await queue.deliver(task);
  const sweep = await runScheduledJob("reservation-holds");
  return { cleanups: held.map(({ statuses }) => statuses.join(",")), sweep };
};

/** Well before the website gives up on a call. */
const promptAnswerMs = 15_000;
const postHogSendTimeMs = 12_000;
const timed = async <A>(run: () => Promise<A>) => {
  const startedAt = Date.now();
  const value = await run();
  return { value, prompt: Date.now() - startedAt < promptAnswerMs };
};

const scenarios: Readonly<Record<string, Scenario>> = {
  // First, while the services haven't read their release switches yet.
  "paid while PostHog is down": async (surface) => {
    analytics.setDown(true);
    const booking = await startBooking(surface);
    const webhook = await notify(nexi.notification(nexi.pay(booking.payment)));
    await queue.settled();
    const returned = await booking.returns();
    const records = await booking.records();
    // Long enough for the services to give up on sending their events.
    await pause(postHogSendTimeMs);
    analytics.setDown(false);
    return { answers: { webhook, returned }, records };
  },
  "paid, then Nexi's webhook": async (surface) => {
    const booking = await startBooking(surface);
    const capture = nexi.pay(booking.payment);
    const returned = await booking.returns();
    await queue.settled();
    const webhook = await notify(nexi.notification(capture));
    await queue.settled();
    const later = await booking.returns();
    return {
      answers: { returned, webhook, later },
      records: await booking.records(),
    };
  },
  "Nexi's webhook before the customer returns": async (surface) => {
    const booking = await startBooking(surface);
    const capture = nexi.pay(booking.payment);
    const webhook = await notify(nexi.notification(capture));
    await queue.settled();
    const returned = await booking.returns();
    return { answers: { webhook, returned }, records: await booking.records() };
  },
  "Nexi's webhook twice, then once more at the same time": async (surface) => {
    const booking = await startBooking(surface);
    const capture = nexi.pay(booking.payment);
    const notification = nexi.notification(capture);
    const first = await notify(notification);
    const second = await notify(notification);
    const together = await Promise.all([
      notify(nexi.notification(capture)),
      notify(nexi.notification(capture)),
      booking.returns(),
    ]);
    await queue.settled();
    const later = await booking.returns();
    return {
      answers: { first, second, together: together.slice(0, 2), later },
      records: await booking.records(),
    };
  },
  "paid after Nexi first failed to open the payment page": async (surface) => {
    nexi.failNextPages(1);
    const booking = await startBooking(surface);
    const opened = nexi.answersAbout(booking.payment);
    const webhook = await notify(nexi.notification(nexi.pay(booking.payment)));
    await queue.settled();
    const returned = await booking.returns();
    return {
      answers: { opened, webhook, returned },
      records: await booking.records(),
    };
  },
  "webhook and return at the same moment": async (surface) => {
    const booking = await startBooking(surface);
    const capture = nexi.pay(booking.payment);
    const [webhook] = await Promise.all([
      notify(nexi.notification(capture)),
      booking.returns(),
      booking.returns(),
    ]);
    await queue.settled();
    const later = await booking.returns();
    return { answers: { webhook, later }, records: await booking.records() };
  },
  declined: async (surface) => {
    const booking = await startBooking(surface);
    const webhook = await notify(
      nexi.notification(nexi.decline(booking.payment))
    );
    const returned = await booking.returns("unknown");
    const ended = await endHold(booking.orderId);
    await queue.settled();
    const later = await booking.returns("unknown");
    return {
      answers: { webhook, returned, ended, later },
      records: await booking.records(),
    };
  },
  "cancelled by the customer": async (surface) => {
    const booking = await startBooking(surface);
    nexi.cancel(booking.payment);
    const returned = await booking.returns("cancelled");
    const ended = await endHold(booking.orderId);
    await queue.settled();
    const later = await booking.returns("cancelled");
    return {
      answers: { returned, ended, later },
      records: await booking.records(),
    };
  },
  "abandoned on the payment page": async (surface) => {
    const booking = await startBooking(surface);
    const returned = await booking.returns("unknown");
    const ended = await endHold(booking.orderId);
    await queue.settled();
    const later = await booking.returns("unknown");
    return {
      answers: { returned, ended, later },
      records: await booking.records(),
    };
  },
  "paid after the hold ended": async (surface) => {
    const booking = await startBooking(surface);
    const ended = await endHold(booking.orderId);
    const released = (await booking.records()).spots;
    const capture = nexi.pay(booking.payment);
    const webhook = await notify(nexi.notification(capture));
    await queue.settled();
    const later = await booking.returns();
    return {
      answers: { ended, released, webhook, later },
      records: await booking.records(),
    };
  },
  "paid after the hold ended, and Nexi's webhook never arrives": async (
    surface
  ) => {
    const booking = await startBooking(surface);
    await endHold(booking.orderId);
    nexi.pay(booking.payment);
    await letTimePass(booking.orderId);
    const sweep = await runScheduledJob("late-payments");
    await queue.settled();
    const records = await booking.records();
    const later = await booking.returns();
    return { answers: { sweep, later }, records };
  },
  "paid after the hold ended, with the space sold out": async (surface) => {
    const booking = await startBooking(surface);
    const ended = await endHold(booking.orderId);
    dotypos.sellOpenSpace(false);
    const webhook = await notify(nexi.notification(nexi.pay(booking.payment)));
    await queue.settled();
    const records = await booking.records();
    const later = await booking.returns();
    dotypos.sellOpenSpace(true);
    return { answers: { ended, webhook, later }, records };
  },
  "paid after the hold ended, while the recovery queue refuses": async (
    surface
  ) => {
    const booking = await startBooking(surface);
    await endHold(booking.orderId);
    const notification = nexi.notification(nexi.pay(booking.payment));
    queue.behave(lateRecovery, { kind: "refuse", times: 100 });
    const refused = await notify(notification);
    queue.behave(lateRecovery, { kind: "accept" });
    const redelivered = await notify(notification);
    await queue.settled();
    const later = await booking.returns();
    return {
      answers: { refused, redelivered, later },
      records: await booking.records(),
    };
  },
  "follow-up queue refuses once": async (surface) => {
    const booking = await startBooking(surface);
    nexi.pay(booking.payment);
    queue.behave(fulfillment, { kind: "refuse", times: 1 });
    const returned = await booking.returns();
    await queue.settled();
    const later = await booking.returns();
    queue.behave(fulfillment, { kind: "accept" });
    return { answers: { returned, later }, records: await booking.records() };
  },
  "follow-up queue refuses every try, then the scheduled sweep": async (
    surface
  ) => {
    const booking = await startBooking(surface);
    nexi.pay(booking.payment);
    queue.behave(fulfillment, { kind: "refuse", times: 100 });
    const { value: returned, prompt } = await timed(() => booking.returns());
    queue.behave(fulfillment, { kind: "accept" });
    await letTimePass(booking.orderId);
    const sweep = await runScheduledJob("paid-fulfillment");
    const records = await booking.records();
    const later = await booking.returns();
    return { answers: { returned, prompt, sweep, later }, records };
  },
  "follow-up queue hangs, then the scheduled sweep": async (surface) => {
    const booking = await startBooking(surface);
    nexi.pay(booking.payment);
    queue.behave(fulfillment, { kind: "hang" });
    const { value: returned, prompt } = await timed(() =>
      orTimeout(booking.returns())
    );
    queue.behave(fulfillment, { kind: "accept" });
    await letTimePass(booking.orderId);
    const sweep = await runScheduledJob("paid-fulfillment");
    const records = await booking.records();
    const later = await booking.returns();
    return { answers: { returned, prompt, sweep, later }, records };
  },
  "follow-up queue refuses the webhook's follow-up": async (surface) => {
    const booking = await startBooking(surface);
    const notification = nexi.notification(nexi.pay(booking.payment));
    queue.behave(fulfillment, { kind: "refuse", times: 100 });
    const refused = await notify(notification);
    queue.behave(fulfillment, { kind: "accept" });
    const redelivered = await notify(notification);
    await queue.settled();
    const later = await booking.returns();
    return {
      answers: { refused, redelivered, later },
      records: await booking.records(),
    };
  },
  "pass paid, then Nexi's webhook": async (surface) => {
    const customer = await signedInCustomer();
    const payment = await surface.buyPass(customer);
    const orderId = await orderOf(payment);
    const capture = nexi.pay(payment);
    const returned = await surface.passStatus(customer, orderId);
    await queue.settled();
    const webhook = await notify(nexi.notification(capture));
    await queue.settled();
    const later = await surface.passStatus(customer, orderId);
    return {
      answers: { returned, webhook, later },
      records: await recordsOf(customer, orderId),
    };
  },
  "pass paid while Nexi can't confirm it": async (surface) => {
    const customer = await signedInCustomer();
    const payment = await surface.buyPass(customer);
    const orderId = await orderOf(payment);
    const capture = nexi.pay(payment);
    nexi.setDown(true);
    const returned = await surface.passStatus(customer, orderId);
    nexi.setDown(false);
    const webhook = await notify(nexi.notification(capture));
    await queue.settled();
    const later = await surface.passStatus(customer, orderId);
    return {
      answers: { returned, webhook, later },
      records: await recordsOf(customer, orderId),
    };
  },
  "pass declined": async (surface) => {
    const customer = await signedInCustomer();
    const payment = await surface.buyPass(customer);
    const orderId = await orderOf(payment);
    const webhook = await notify(nexi.notification(nexi.decline(payment)));
    const returned = await surface.passStatus(customer, orderId);
    return {
      answers: { webhook, returned },
      records: await recordsOf(customer, orderId),
    };
  },
  "pass cancelled by the customer": async (surface) => {
    const customer = await signedInCustomer();
    const payment = await surface.buyPass(customer);
    const orderId = await orderOf(payment);
    const webhook = await notify(nexi.notification(nexi.cancel(payment)));
    const returned = await surface.passStatus(customer, orderId);
    return {
      answers: { webhook, returned },
      records: await recordsOf(customer, orderId),
    };
  },
  "pass declined, then paid with another card": async (surface) => {
    const customer = await signedInCustomer();
    const payment = await surface.buyPass(customer);
    const orderId = await orderOf(payment);
    await notify(nexi.notification(nexi.decline(payment)));
    const declined = await surface.passStatus(customer, orderId);
    const webhook = await notify(nexi.notification(nexi.pay(payment)));
    await queue.settled();
    const returned = await surface.passStatus(customer, orderId);
    return {
      answers: { declined, webhook, returned },
      records: await recordsOf(customer, orderId),
    };
  },
  "pass, Nexi's webhook twice before the customer returns": async (surface) => {
    const customer = await signedInCustomer();
    const payment = await surface.buyPass(customer);
    const orderId = await orderOf(payment);
    const notification = nexi.notification(nexi.pay(payment));
    const webhook = [await notify(notification), await notify(notification)];
    await queue.settled();
    const returned = await surface.passStatus(customer, orderId);
    return {
      answers: { webhook, returned },
      records: await recordsOf(customer, orderId),
    };
  },
  "saved card, which only Nexi's webhook reports": async () => {
    const customer = await signedInCustomer();
    const card = await startSavedCard(customer);
    const forged = await card.notify({
      ...card.notification,
      securityToken: randomHex(32),
    });
    nexi.setDown(true);
    const unconfirmed = await card.notify();
    nexi.setDown(false);
    const before = await card.saved();
    const redelivered = await card.notify();
    const repeated = await card.notify();
    return {
      answers: {
        forged,
        unconfirmed,
        before,
        redelivered,
        repeated,
        saved: await card.saved(),
      },
      records: await recordsOf(customer, card.orderId),
    };
  },
};

/** Answers once every service serves its health check. */
const servicesReady = async () => {
  const deadline = Date.now() + 60_000;
  for (const origin of [
    services.api,
    services.webhooks,
    workers.tasks,
    workers.scheduler,
  ]) {
    while (true) {
      const ready = await fetch(`${origin}/healthz`).then(
        ({ ok }) => ok,
        () => false
      );
      if (ready) break;
      if (Date.now() > deadline) throw new Error(`${origin} did not start`);
      await pause(200);
    }
  }
};

const [surface] = [website, app].filter(
  ({ name }) => name === process.env.SURFACE
);
if (!surface) throw new Error("SURFACE names neither the website nor the app");

const checkouts: Checkout[] = [];

await startProviders("/harness");
await servicesReady();
for (const [name, scenario] of Object.entries(scenarios)) {
  const startedAt = Date.now();
  const outcome = await scenario(surface).catch((error: unknown) => ({
    failure: String(error),
  }));
  queue.behave(fulfillment, { kind: "accept" });
  queue.behave(lateRecovery, { kind: "accept" });
  dotypos.sellOpenSpace(true);
  nexi.setDown(false);
  nexi.failNextPages(0);
  await queue.settled();
  // The last log lines still belong to this scenario.
  await pause(300);
  checkouts.push({ name, startedAt, endedAt: Date.now(), ...outcome });
}
// The services send their events in batches, at most ten seconds apart.
await pause(11_000);
const findings: Findings = {
  checkouts: checkouts.map((checkout) =>
    "records" in checkout
      ? { ...checkout, analytics: analytics.about(checkout.records.subjects) }
      : checkout
  ),
  unexpectedRequests,
};
process.stdout.write(JSON.stringify(findings), () => process.exit(0));
