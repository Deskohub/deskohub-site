import { afterEach, expect, test } from "bun:test";
import {
  SavedCardError,
  SavedCardService,
} from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card.service";
import { capturedCloudLog } from "@deskohub/workspace-backend/shared/testing/cloud-log-fixtures";
import { Effect, Layer } from "effect";
import { call, disposeServers, serve } from "../worker-route.test-utils";
import { savedCardWebhookRoutes } from "./saved-card-webhook-route";
import { webhookRoutes } from "./webhook-routes";

const path = "/webhooks/nexi/cards";
const securityToken = "synthetic-security-token-4815";
const orderId = "card-order-16";
const eventId = "synthetic-event-23";
const notification = JSON.stringify({
  eventId,
  securityToken,
  operation: {
    orderId,
    operationType: "CARD_VERIFICATION",
    operationResult: "EXECUTED",
  },
});

type Reconcile = SavedCardService["Service"]["reconcileEnrollmentByOrderId"];

const settled: { orderId: string; presented: string | undefined }[] = [];
const confirmed: Reconcile = (orderId, presented) =>
  Effect.sync(() => {
    settled.push({ orderId, presented });
    return "confirmed";
  });

const savedCards = (reconcileEnrollmentByOrderId: Reconcile) =>
  Layer.mock(SavedCardService, { reconcileEnrollmentByOrderId });

const deliver = (
  services: Layer.Layer<SavedCardService, unknown>,
  init: RequestInit = {}
) => {
  const log = capturedCloudLog();
  const routes = savedCardWebhookRoutes(services).pipe(
    // Merged, so the request's own fiber logs here as well.
    Layer.provideMerge(log.layer)
  );
  const response = call(path, serve(routes, {}), {
    method: "POST",
    body: notification,
    ...init,
  });
  return { response, log: log.lines };
};

/** Nothing a caller sent may reach the log. */
const expectNothingSent = (log: readonly string[]) => {
  const text = log.join("\n");
  for (const sent of [securityToken, orderId, eventId]) {
    expect(text).not.toContain(sent);
  }
};

afterEach(async () => {
  settled.length = 0;
  await disposeServers();
});

test("acknowledges a settled notification and logs only its outcome", async () => {
  const { response, log } = deliver(savedCards(confirmed));

  const answer = await response;
  expect(answer.status).toBe(200);
  expect(answer.headers.get("cache-control")).toBe("private, no-store");
  expect(settled).toEqual([{ orderId, presented: securityToken }]);
  expect(log.join("\n")).toContain('"outcome":"confirmed"');
  expectNothingSent(log);
});

test("settles a notification with an extra number too large to be finite", async () => {
  const { response } = deliver(savedCards(confirmed), {
    body: notification.replace("{", '{"extra":1e400,'),
  });

  expect((await response).status).toBe(200);
  expect(settled).toEqual([{ orderId, presented: securityToken }]);
});

test.each([
  [
    "an unknown enrollment",
    notification,
    () => Effect.succeed("not_found"),
    202,
    "nexi_cards_webhook_unknown_enrollment",
  ],
  [
    "a missing security token",
    JSON.stringify({ eventId, operation: { orderId } }),
    confirmed,
    202,
    "nexi_cards_webhook_missing_security_token",
  ],
  [
    "a body cut off inside the token",
    `{"operation":{"orderId":"${orderId}"},"securityToken":"${securityToken}`,
    confirmed,
    400,
    "nexi_cards_webhook_parse_failed",
  ],
  [
    "a token of the wrong type",
    JSON.stringify({ securityToken: [securityToken], operation: { orderId } }),
    confirmed,
    400,
    "nexi_cards_webhook_parse_failed",
  ],
  [
    "a service that is unavailable",
    notification,
    () =>
      Effect.fail(
        new SavedCardError({
          code: "unavailable",
          cause: new Error(`synthetic failure about ${securityToken}`),
        })
      ),
    500,
    "nexi_cards_webhook_unavailable",
  ],
] satisfies [string, string, Reconcile, number, string][])(
  "answers %s with its refusal and logs nothing the caller sent",
  async (_name, body, reconcile, status, code) => {
    const { response, log } = deliver(savedCards(reconcile), { body });

    const answer = await response;
    expect(answer.status).toBe(status);
    expect(await answer.json()).toMatchObject({ code });
    expect(settled).toEqual([]);
    expect(log.join("\n")).toContain(code);
    expectNothingSent(log);
  }
);

test.each([
  [
    "the services can't be built",
    Layer.effect(SavedCardService, Effect.fail("synthetic missing setting")),
  ],
  [
    "the settlement dies",
    savedCards(() => Effect.die(new Error("synthetic defect"))),
  ],
])("answers 500 so Nexi can deliver again when %s", async (_name, services) => {
  const { response, log } = deliver(services);

  expect((await response).status).toBe(500);
  expectNothingSent(log);
});

// The website's card route answers 400 here; asking for a retry is intended.
test("answers 500 when the body fails to arrive", async () => {
  const { response } = deliver(savedCards(confirmed), {
    body: new ReadableStream({
      start: (controller) => controller.error(new Error("connection reset")),
    }),
  });

  expect((await response).status).toBe(500);
  expect(settled).toEqual([]);
});

test("finishes the settlement when Nexi hangs up", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const caller = new AbortController();
  const { response } = deliver(
    savedCards((...input) =>
      Effect.sync(() => started.resolve()).pipe(
        Effect.andThen(Effect.promise(() => release.promise)),
        Effect.andThen(confirmed(...input)),
        Effect.ensuring(Effect.sync(() => finished.resolve()))
      )
    ),
    { signal: caller.signal }
  );
  await started.promise;
  caller.abort();
  release.resolve();
  await response.catch(() => undefined);
  await finished.promise;

  expect(settled).toEqual([{ orderId, presented: securityToken }]);
});

const deploymentSettings = {
  WORKSPACE_DEPLOYMENT_STAGE: "production",
  DATABASE_URL: "postgres://user:pass@127.0.0.1:1/db",
  NEXI_API_KEY: "synthetic-nexi-key",
  NEXI_API_ORIGIN: "https://nexi.example.test",
};

test.each([
  // The services were built: the notification itself is what is refused.
  ["database and Nexi settings alone", deploymentSettings, 202],
  // The route still mounts; only the delivery fails.
  ["no settings", {}, 500],
])("the deployment's own route with %s", async (_name, settings, status) => {
  const response = await call(path, serve(webhookRoutes(), settings), {
    method: "POST",
    body: JSON.stringify({ operation: { orderId } }),
  });

  expect(response.status).toBe(status);
});
