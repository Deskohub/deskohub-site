import { afterEach, expect, test } from "bun:test";
import { ReservationInviteeNoticeWorker } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitee-notice-worker";
import { Effect, Layer } from "effect";
import { reservationInviteeNoticesRoute } from "./reservation-invitee-notices-route";
import { workspaceRoutes } from "./routes";
import {
  bearer,
  call,
  disposeServers,
  schedulerEnvironment,
  serve,
} from "./worker-route.test-utils";

const path = "/api/cron/workspace/reservation-invitee-notices";
const summary = { delivered: 2, deferred: 1, skipped: 0, uncertain: 0 };
const runs: { now: Temporal.Instant; limit: number }[] = [];
const worker = (fail = false) =>
  Layer.succeed(ReservationInviteeNoticeWorker, {
    drain: (input) => {
      runs.push(input);
      return fail
        ? Effect.die("database unavailable")
        : Effect.succeed(summary);
    },
    dispatchAddedInvitations: () => Effect.die("unused"),
    resendUnderNoticeLock: () => Effect.die("unused"),
  });

afterEach(async () => {
  runs.length = 0;
  await disposeServers();
});

test("drains due invitee notices for the scheduler invoker", async () => {
  const handler = serve(
    reservationInviteeNoticesRoute(worker()),
    schedulerEnvironment
  );
  const before = Temporal.Now.instant();
  const response = await call(path, handler, { headers: await bearer() });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(summary);
  expect(runs).toHaveLength(1);
  expect(runs[0]?.limit).toBe(240);
  expect(
    Temporal.Instant.compare(runs[0]?.now ?? before, before)
  ).toBeGreaterThanOrEqual(0);
});

test("rejects requests without the scheduler invoker's identity", async () => {
  const handler = serve(
    reservationInviteeNoticesRoute(worker()),
    schedulerEnvironment
  );

  expect((await call(path, handler)).status).toBe(401);
  expect(
    (
      await call(path, handler, {
        headers: await bearer({ email: "other-invoker" }),
      })
    ).status
  ).toBe(403);
  expect(runs).toHaveLength(0);
});

test("answers a failed drain with a bodiless 500 so the scheduler retries", async () => {
  const handler = serve(
    reservationInviteeNoticesRoute(worker(true)),
    schedulerEnvironment
  );
  const response = await call(path, handler, { headers: await bearer() });

  expect(response.status).toBe(500);
  expect(await response.text()).toBe("");
});

test("mounts on the scheduler worker only, without provider config", async () => {
  for (const role of ["api", "tasks-worker", "scheduler-worker"]) {
    const handler = serve(
      workspaceRoutes(() => Layer.empty),
      {
        WORKSPACE_DEPLOYMENT_STAGE: "production",
        WORKSPACE_SERVICE_ROLE: role,
      }
    );
    expect((await call(path, handler)).status).toBe(
      role === "scheduler-worker" ? 401 : 404
    );
  }
});
