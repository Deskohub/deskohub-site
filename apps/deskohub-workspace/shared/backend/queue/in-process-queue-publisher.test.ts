import "@/shared/testing/workspace-test-env";

import { beforeEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { CallerContextLive } from "@deskohub/workspace-backend";
import { workspaceRpcOptions } from "@deskohub/workspace-backend/application-rpc-options";
import {
  type CacheInvalidationBatch,
  enqueueCacheInvalidation,
} from "@deskohub/workspace-backend/shared/frontend-invalidation-queue";
import {
  ContactRpcs,
  layerCallerContextClient,
  makeWorkspaceRpcClient,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import {
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Exit, Layer } from "effect";
import { RpcServer } from "effect/rpc";
import type { QueuePublication } from "./queue-publisher";

const queued: unknown[][] = [];
const queue = await import("@vercel/queue");
mock.module("@vercel/queue", () => ({
  ...queue,
  send: async (...message: unknown[]) => {
    queued.push(message);
  },
}));
const revalidated: unknown[][] = [];
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  revalidateTag: (...tag: unknown[]) => revalidated.push(tag),
  revalidatePath: (...path: unknown[]) => revalidated.push(path),
}));
let afterResponse: Array<() => unknown> = [];
let refuseAfter = false;
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: (work: () => unknown) => {
    if (refuseAfter) throw new Error("No request is being served");
    afterResponse.push(work);
  },
}));
const { InProcessQueuePublisher } = await import(
  "./in-process-queue-publisher"
);
const { QueuePublisher } = await import("./queue-publisher");
const { layerInProcessRpcProtocol } = await import(
  "@/shared/rpc/in-process-workspace-rpc.server"
);
const { toWorkspaceWebHandler } = await import(
  "@/shared/backend/workspace-effect"
);
const { RequestCaller } = await import(
  "@/shared/rpc/workspace-rpc-client.server"
);

beforeEach(() => {
  queued.length = 0;
  revalidated.length = 0;
  afterResponse = [];
  refuseAfter = false;
});

test("a message from a handler in this process reaches the website's queue", async () => {
  const publication = {
    topic: "synthetic-topic",
    message: { id: "synthetic" },
    options: { idempotencyKey: "synthetic-key", delaySeconds: 5 },
  } satisfies QueuePublication;
  const serve = toWorkspaceWebHandler(
    RpcServer.layerHttp({ ...workspaceRpcOptions, group: ContactRpcs }).pipe(
      Layer.provide(
        Layer.mergeAll(
          ContactRpcs.toLayer(
            Effect.map(QueuePublisher, (publisher) =>
              ContactRpcs.of({
                "Contact.submit": () =>
                  publisher
                    .publish(publication)
                    .pipe(Effect.asVoid, Effect.orDie),
              })
            )
          ),
          CallerContextLive,
          WorkspaceRpcSerialization
        )
      ),
      Layer.provide(InProcessQueuePublisher)
    )
  );

  await Effect.runPromise(
    makeWorkspaceRpcClient().pipe(
      Effect.flatMap((client) =>
        client.submitContact({
          name: "Synthetic Visitor",
          email: testEmailAddress("in-process-queue"),
          message: "Synthetic message",
        })
      ),
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          layerInProcessRpcProtocol(serve),
          layerCallerContextClient(RequestCaller.public("en-US"))
        )
      )
    )
  );

  expect(queued).toEqual([
    [publication.topic, publication.message, publication.options],
  ]);
});

const invalidate = (batch: CacheInvalidationBatch) =>
  Effect.runPromiseExit(
    enqueueCacheInvalidation(batch, "synthetic-generation").pipe(
      Effect.provide(InProcessQueuePublisher)
    )
  );

test("refreshes the website's own cache after the response instead of queueing", async () => {
  const tag = workspaceCacheTag(workspaceCacheTags.reservations);

  expect(
    await invalidate({ tags: [tag], paths: ["/en-US/admin/customers/1"] })
  ).toMatchObject({ _tag: "Success" });
  expect(revalidated).toEqual([]);

  for (const work of afterResponse) await work();
  expect(revalidated).toEqual([
    [tag, { expire: 0 }],
    ["/en-US/admin/customers/1"],
  ]);
  expect(queued).toEqual([]);
});

test("reports a refresh Next can't take as a failed publication", async () => {
  refuseAfter = true;
  expect(
    await invalidate({
      tags: [workspaceCacheTag(workspaceCacheTags.reservations)],
    })
  ).toMatchObject(Exit.fail({ _tag: "QueueMessageSendError" }));
});
