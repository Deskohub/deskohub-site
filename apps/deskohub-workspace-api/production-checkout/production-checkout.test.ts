/**
 * Books and buys through the production image itself: its API, webhooks and
 * worker services run as deployed, against stand-ins for the providers.
 * `test.sh` builds the image and names it here; without one, this skips.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Findings, Observation } from "./scenarios";

const image = process.env.PRODUCTION_CHECKOUT_IMAGE;
const migrations = join(
  import.meta.dir,
  "../../../packages/workspace-backend/src/db/migrations"
);
const runTimeoutMs = 240_000;

type SurfaceName = "website" | "app";

interface Expectation {
  readonly answers: Observation["answers"];
  readonly records: Partial<Observation["records"]>;
  readonly analytics?: readonly string[];
  /** The errors the services log, as `<service>: <message>`. */
  readonly errors?: readonly string[];
}

const waiting = {
  status: "paid_waiting_fulfillment",
  payment: "paid",
  fulfillment: "not_started",
};
const confirmed = {
  status: "paid_awaiting_delivery",
  payment: "paid",
  fulfillment: "awaiting_delivery",
};
/** Confirmed by the scheduled job, three hours after the payment. */
const confirmedLate = { ...confirmed, status: "paid_delivery_delayed" };
const ended = { cleanups: ["200"], sweep: 200 };

/** The website reports the start of a booking itself. */
const bookingEvents = (surface: SurfaceName, ...events: readonly string[]) =>
  [
    ...events,
    "payment started",
    ...(surface === "app" ? ["reservation started"] : []),
  ].toSorted();

const paidOnce = {
  payments: ["paid/not_required"],
  reservation: "confirmed/paid/awaiting_delivery",
  spots: ["CONFIRMED"],
  followUps: ["workspace-paid-fulfillment: 200"],
  emails: 1,
};
const paidByScheduledJob = { ...paidOnce, followUps: [] };
const paidEvents = (surface: SurfaceName) =>
  bookingEvents(surface, "payment completed", "reservation completed");
const released = (outcome: string) => ({
  payments: [`${outcome}/not_required`],
  reservation: `cancelled/${outcome}/not_started`,
  spots: ["CANCELLED"],
  followUps: [],
  emails: 0,
});
/** The late payment got a new spot in place of the released one. */
const recovered = {
  payments: ["paid/not_required"],
  reservation: "confirmed/paid/awaiting_delivery",
  spots: ["CANCELLED", "CONFIRMED"],
  followUps: ["workspace-late-payment-recovery: 200"],
  emails: 1,
};
const paidPass = {
  payments: ["paid/not_required"],
  spots: [],
  followUps: [],
  emails: 1,
};
const unpaidPass = (outcome: string) => ({
  payments: [`${outcome}/not_required`],
  spots: [],
  followUps: [],
  emails: 0,
});
const refusedWebhook = [
  "webhooks: Queue message could not be published",
  "webhooks: RPC call answered as unavailable",
  "webhooks: Webhook processing failed",
];

const expectations: Readonly<
  Record<string, (surface: SurfaceName) => Expectation>
> = {
  "paid while PostHog is down": () => ({
    answers: { webhook: 200, returned: confirmed },
    records: paidOnce,
  }),
  "paid, then Nexi's webhook": (surface) => ({
    answers: { returned: waiting, webhook: 200, later: confirmed },
    records: paidOnce,
    analytics: paidEvents(surface),
  }),
  "Nexi's webhook before the customer returns": (surface) => ({
    answers: { webhook: 200, returned: confirmed },
    records: paidOnce,
    analytics: paidEvents(surface),
  }),
  "Nexi's webhook twice, then once more at the same time": (surface) => ({
    answers: {
      first: 200,
      second: 200,
      together: [200, 200],
      later: confirmed,
    },
    records: paidOnce,
    analytics: paidEvents(surface),
  }),
  "paid after Nexi first failed to open the payment page": (surface) => ({
    answers: {
      // The server asked whether Nexi holds the order before asking again.
      opened: ["POST 503", "GET 404", "POST 200"],
      webhook: 200,
      returned: confirmed,
    },
    records: paidOnce,
    analytics: paidEvents(surface),
    errors: ["api: Nexi hosted payment page request failed"],
  }),
  "webhook and return at the same moment": (surface) => ({
    answers: { webhook: 200, later: confirmed },
    records: paidOnce,
    analytics: paidEvents(surface),
  }),
  declined: (surface) => {
    const failed = {
      status: "payment_failed",
      payment: "failed",
      fulfillment: "not_started",
    };
    return {
      answers: { webhook: 200, returned: failed, ended, later: failed },
      records: released("failed"),
      analytics: bookingEvents(
        surface,
        "payment failed",
        "reservation abandoned"
      ),
    };
  },
  "cancelled by the customer": (surface) => {
    const cancelled = {
      status: "cancelled",
      payment: "cancelled",
      fulfillment: "not_started",
    };
    return {
      answers: { returned: cancelled, ended, later: cancelled },
      records: released("cancelled"),
      analytics: bookingEvents(
        surface,
        "payment abandoned",
        "reservation abandoned"
      ),
    };
  },
  "abandoned on the payment page": (surface) => ({
    answers: {
      returned: { status: "pending", payment: "pending" },
      ended,
      later: { status: "expired", payment: "expired" },
    },
    records: released("expired"),
    analytics: bookingEvents(surface, "reservation abandoned"),
  }),
  "paid after the hold ended": () => ({
    answers: { ended, released: ["CANCELLED"], webhook: 200, later: confirmed },
    records: recovered,
  }),
  "paid after the hold ended, and Nexi's webhook never arrives": () => ({
    answers: { sweep: 200, later: confirmed },
    records: recovered,
  }),
  "paid after the hold ended, with the space sold out": () => ({
    answers: { ended, webhook: 200, later: { status: "late_payment_refund" } },
    records: {
      payments: ["paid/required"],
      reservation: "cancelled/paid/not_started",
      spots: ["CANCELLED"],
      followUps: ["workspace-late-payment-recovery: 200"],
      emails: 0,
    },
  }),
  "paid after the hold ended, while the recovery queue refuses": () => ({
    answers: { refused: 500, redelivered: 200, later: confirmed },
    records: recovered,
    errors: refusedWebhook,
  }),
  "follow-up queue refuses once": (surface) => ({
    answers: { returned: waiting, later: confirmed },
    records: paidOnce,
    analytics: paidEvents(surface),
  }),
  "follow-up queue refuses every try, then the scheduled sweep": (surface) => ({
    answers: {
      // The app's call books the spot itself when it can't queue the follow-up.
      returned: surface === "app" ? confirmed : waiting,
      prompt: true,
      sweep: 200,
      later: confirmedLate,
    },
    records: paidByScheduledJob,
    analytics: paidEvents(surface),
    errors: [
      ...(surface === "app"
        ? [
            "api: Paid order fulfillment could not be enqueued; fulfilling inline",
          ]
        : []),
      "api: Queue message could not be published",
    ],
  }),
  "follow-up queue hangs, then the scheduled sweep": (surface) => ({
    answers: {
      // The app's call books the spot itself when it can't queue the follow-up.
      returned: surface === "app" ? confirmed : waiting,
      prompt: true,
      sweep: 200,
      later: confirmedLate,
    },
    records: paidByScheduledJob,
    analytics: paidEvents(surface),
    errors: [
      ...(surface === "app"
        ? [
            "api: Paid order fulfillment could not be enqueued; fulfilling inline",
          ]
        : []),
      "api: Queue message could not be published",
    ],
  }),
  "follow-up queue refuses the webhook's follow-up": (surface) => ({
    answers: { refused: 500, redelivered: 200, later: confirmed },
    records: paidOnce,
    analytics: paidEvents(surface),
    errors: refusedWebhook,
  }),
  "pass paid, then Nexi's webhook": () => ({
    answers: {
      returned: { status: "paid" },
      webhook: 200,
      later: { status: "paid" },
    },
    records: paidPass,
  }),
  "pass paid while Nexi can't confirm it": () => ({
    answers: {
      returned: { status: "pending" },
      webhook: 200,
      later: { status: "paid" },
    },
    records: paidPass,
    errors: [
      "api: Nexi order lookup failed",
      "api: Provider payment outcome verification failed",
    ],
  }),
  "pass declined": () => ({
    answers: { webhook: 200, returned: { status: "failed" } },
    records: unpaidPass("failed"),
  }),
  "pass cancelled by the customer": () => ({
    answers: { webhook: 200, returned: { status: "cancelled" } },
    records: unpaidPass("cancelled"),
  }),
  "pass declined, then paid with another card": () => ({
    answers: {
      declined: { status: "failed" },
      webhook: 200,
      returned: { status: "paid" },
    },
    records: paidPass,
  }),
  "pass, Nexi's webhook twice before the customer returns": () => ({
    answers: { webhook: [200, 200], returned: { status: "paid" } },
    records: paidPass,
  }),
  "saved card, which only Nexi's webhook reports": () => ({
    answers: {
      forged: 202,
      unconfirmed: 500,
      before: ["pending"],
      redelivered: 200,
      repeated: 200,
      saved: ["confirmed", "active VISA 1111"],
    },
    records: { payments: [], spots: [], followUps: [], emails: 0 },
    errors: ["webhooks: Webhook processing failed"],
  }),
};

interface LoggedError {
  readonly at: number;
  readonly text: string;
}

/** Expected whenever a booking's payment ended without money. */
const falseAlarm = "Checkout status summary missing payment attempt";

/** A service's errors, its false alarms, and whatever it wrote that isn't a log entry. */
const readErrors = (service: string, log: string): LoggedError[] =>
  log
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      if (!line.startsWith("{")) {
        return [{ at: 0, text: `${service} wrote: ${line}` }];
      }
      const { severity, time, timestamp, message } = JSON.parse(line);
      return severity === "ERROR" ||
        severity === "CRITICAL" ||
        message === falseAlarm
        ? [
            {
              at: Date.parse(timestamp ?? time),
              text: `${service}: ${message}`,
            },
          ]
        : [];
    });

const runSurface = async (surface: SurfaceName, productionImage: string) => {
  const output = await mkdtemp(join(tmpdir(), "production-checkout-"));
  try {
    const run = Bun.spawn(
      [
        "bash",
        join(import.meta.dir, "run.sh"),
        productionImage,
        migrations,
        surface,
        output,
      ],
      { stdout: "inherit", stderr: "inherit" }
    );
    const exitCode = await run.exited;
    const read = (name: string) => Bun.file(join(output, name)).text();
    const logs = await Promise.all(
      ["api", "webhooks", "tasks-worker", "scheduler-worker"].map(
        async (service) => readErrors(service, await read(`${service}.log`))
      )
    );
    const findings: Findings = JSON.parse(await read("findings.json"));
    return { exitCode, ...findings, errors: logs.flat() };
  } finally {
    await rm(output, { recursive: true, force: true });
  }
};

describe.skipIf(!image)("checkouts through the production image", () => {
  let runs: Record<SurfaceName, Awaited<ReturnType<typeof runSurface>>>;

  beforeAll(async () => {
    if (!image) return;
    const [website, app] = await Promise.all([
      runSurface("website", image),
      runSurface("app", image),
    ]);
    runs = { website, app };
  }, runTimeoutMs);

  describe.each(["website", "app"] as const)("%s", (surface) => {
    test.each(Object.keys(expectations))("%s", (name) => {
      const expected = expectations[name]?.(surface);
      const { checkouts, errors } = runs[surface];
      const found = checkouts.find((checkout) => checkout.name === name);
      if (!expected || !found) throw new Error("The scenario did not run");
      const { errors: expectedErrors = [], ...outcome } = expected;
      expect(found).toMatchObject({ ...outcome });
      const logged = errors
        .filter(({ at }) => at >= found.startedAt && at <= found.endedAt)
        .map(({ text }) => text);
      expect([...new Set(logged)].toSorted()).toEqual(
        [...expectedErrors].toSorted()
      );
    });

    test("nothing else went wrong", () => {
      const { exitCode, checkouts, unexpectedRequests, errors } = runs[surface];
      expect(exitCode).toBe(0);
      expect(checkouts.map(({ name }) => name)).toEqual(
        Object.keys(expectations)
      );
      expect(unexpectedRequests).toEqual([]);
      const outsideScenarios = errors.filter(
        ({ at }) =>
          !checkouts.some(
            ({ startedAt, endedAt }) => at >= startedAt && at <= endedAt
          )
      );
      expect(outsideScenarios).toEqual([]);
    });
  });
});
