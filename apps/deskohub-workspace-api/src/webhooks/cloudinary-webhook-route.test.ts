import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  CloudinaryWebhookVerifier,
  makeCloudinaryRuntimeConfigLayer,
} from "@deskohub/cloudinary/webhook";
import {
  QueueMessageSendError,
  type QueuePublication,
  QueuePublisher,
} from "@deskohub/workspace-backend/shared/backend/queue/queue-publisher";
import { cacheInvalidationTopic } from "@deskohub/workspace-backend/shared/frontend-invalidation-queue";
import { workspaceCacheTags } from "@deskohub/workspace-rpc/cache-tags";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { workspaceHttpRouterOptions } from "../http-server";
import {
  cloudinaryWebhookRoute,
  cloudinaryWebhookRoutes,
} from "./cloudinary-webhook-route";

const apiSecret = "synthetic-cloudinary-webhook-secret";
const url = "http://localhost/webhooks/cloudinary";
const payload = JSON.stringify({
  notification_type: "upload",
  public_id: "synthetic/gallery-photo",
});

let published: QueuePublication[] = [];
let publishFails = false;

const verifier = CloudinaryWebhookVerifier.Default.pipe(
  Layer.provide(
    makeCloudinaryRuntimeConfigLayer({
      cloudName: "synthetic-cloud",
      apiKey: "synthetic-key",
      apiSecret,
      serviceName: "deskohub-workspace",
    })
  )
);

const publisher = Layer.succeed(QueuePublisher, {
  publish: (publication) =>
    publishFails
      ? Effect.fail(new QueueMessageSendError({ topic: publication.topic }))
      : Effect.sync(() => {
          published.push(publication);
          return "published" as const;
        }),
});

const server = HttpRouter.toWebHandler(
  cloudinaryWebhookRoute(Layer.mergeAll(verifier, publisher)),
  workspaceHttpRouterOptions
);

afterEach(() => {
  published = [];
  publishFails = false;
});

const sign = (body: string, timestamp: number) =>
  createHash("sha1").update(`${body}${timestamp}${apiSecret}`).digest("hex");

const deliver = (
  body: string,
  headers: Record<string, string> = signedHeaders(body)
) => server.handler(new Request(url, { method: "POST", body, headers }));

const signedHeaders = (body: string) => {
  const timestamp = Math.floor(Date.now() / 1000);
  return {
    "x-cld-signature": sign(body, timestamp),
    "x-cld-timestamp": `${timestamp}`,
  };
};

test("queues the gallery cache expiry for a signed delivery", async () => {
  const response = await deliver(payload);

  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(published).toEqual([
    {
      topic: cacheInvalidationTopic,
      message: { tags: [workspaceCacheTags.cloudinary] },
      options: { idempotencyKey: expect.any(String) },
    },
  ]);
});

for (const [name, headers] of [
  ["a missing signature", {}],
  [
    "a wrong signature",
    {
      "x-cld-signature": sign(`${payload} `, Math.floor(Date.now() / 1000)),
      "x-cld-timestamp": `${Math.floor(Date.now() / 1000)}`,
    },
  ],
  [
    "a stale timestamp",
    {
      "x-cld-signature": sign(payload, 1_700_000_000),
      "x-cld-timestamp": "1700000000",
    },
  ],
] as const) {
  test(`answers 401 without queueing anything for ${name}`, async () => {
    const response = await deliver(payload, headers);

    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(published).toEqual([]);
  });
}

test("answers 400 for a signed body that is not JSON", async () => {
  const response = await deliver("not json");

  expect(response.status).toBe(400);
  expect(published).toEqual([]);
});

test("answers 500 so Cloudinary retries when the expiry cannot be queued", async () => {
  publishFails = true;

  const response = await deliver(payload);

  expect(response.status).toBe(500);
  expect(await response.json()).not.toHaveProperty("code");
});

/** The service's own wiring, over the given environment and no network. */
const configuredServer = (env: Record<string, string>) =>
  HttpRouter.toWebHandler(
    cloudinaryWebhookRoutes().pipe(
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))
    ),
    workspaceHttpRouterOptions
  );

test("verifies with the service's Cloudinary secret and retries until Cloud Tasks is configured", async () => {
  const configured = configuredServer({
    NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "synthetic-cloud",
    CLOUDINARY_API_KEY: "synthetic-key",
    CLOUDINARY_API_SECRET: apiSecret,
  });
  const post = (headers: Record<string, string>) =>
    configured.handler(
      new Request(url, { method: "POST", body: payload, headers })
    );
  try {
    expect((await post({})).status).toBe(401);
    expect((await post(signedHeaders(payload))).status).toBe(500);
  } finally {
    await configured.dispose();
  }
});

test("answers 500 while the Cloudinary settings are missing", async () => {
  const configured = configuredServer({});
  try {
    const response = await configured.handler(
      new Request(url, {
        method: "POST",
        body: payload,
        headers: signedHeaders(payload),
      })
    );
    expect(response.status).toBe(500);
  } finally {
    await configured.dispose();
  }
});
