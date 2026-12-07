import { afterEach, expect, test } from "bun:test";
import { ReservationInviteeRetention } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitee-retention.service";
import { Effect, Layer } from "effect";
import { reservationInviteeRetentionRoute } from "./reservation-invitee-retention-route";
import { workspaceRoutes } from "./routes";
import {
  bearer,
  call,
  disposeServers,
  schedulerEnvironment,
  serve,
} from "./worker-route.test-utils";

const path = "/api/cron/workspace/reservation-invitees";
const counts = { deleted: 2, reduced: 1, failed: 0 };
const runs: { now: Temporal.Instant; limit: number }[] = [];
const retention = (fail = false) =>
  Layer.succeed(ReservationInviteeRetention, {
    purgeDue: (input) => {
      runs.push(input);
      return fail ? Effect.die("database unavailable") : Effect.succeed(counts);
    },
  });

afterEach(async () => {
  runs.length = 0;
  await disposeServers();
});

test("purges due invitee addresses for the scheduler invoker", async () => {
  const handler = serve(
    reservationInviteeRetentionRoute(retention()),
    schedulerEnvironment
  );
  const before = Temporal.Now.instant();
  const response = await call(path, handler, { headers: await bearer() });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(counts);
  expect(runs).toHaveLength(1);
  expect(runs[0]?.limit).toBe(25);
  expect(
    Temporal.Instant.compare(runs[0]?.now ?? before, before)
  ).toBeGreaterThanOrEqual(0);
});

test("rejects requests without the scheduler invoker's identity", async () => {
  const handler = serve(
    reservationInviteeRetentionRoute(retention()),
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
  expect(
    (await call(path, handler, { method: "POST", headers: await bearer() }))
      .status
  ).toBe(404);
  expect(runs).toHaveLength(0);
});

test("answers a failed purge with a bodiless 500 so the scheduler retries", async () => {
  const handler = serve(
    reservationInviteeRetentionRoute(retention(true)),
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
