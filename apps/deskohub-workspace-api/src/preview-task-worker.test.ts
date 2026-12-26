import { expect, test } from "bun:test";
import type { QueueConsumer } from "@deskohub/workspace-backend/shared/backend/queue/queue-consumer";
import { previewQueueTopics } from "@deskohub/workspace-cloud-run/preview-environment";
import { sha256Hex } from "@deskohub/workspace-cloud-run/sha256";
import { workspaceQueueContracts } from "@deskohub/workspace-infrastructure/src/contracts/queue-contracts";
import { workspaceScheduleContracts } from "@deskohub/workspace-infrastructure/src/contracts/schedule-contracts";
import { Effect } from "effect";
import { HttpRouter } from "effect/http";
import type { PreviewCacheTaskTransport } from "./preview-cache-task";
import {
  envFor,
  inputFor,
  own,
  signer,
  taskRequest,
} from "./preview-queue-task.test-utils";
import { previewTaskWorker } from "./preview-task-worker";

const paid = "workspace-paid-fulfillment";
const cache = "workspace-cache-invalidation";
const origin = "https://workspace-synthetic-1878.vercel.app";
const health = () => new Request("https://worker.invalid/healthz");

const fixture = () => {
  const calls: string[] = [];
  const consume: QueueConsumer<never> = (delivery) =>
    Effect.sync(() => {
      calls.push(delivery.topic);
      return { _tag: "Handled" };
    });
  const consumers = {
    "workspace-email-automation-unit": consume,
    [paid]: consume,
    "workspace-late-payment-recovery": consume,
    "workspace-reservation-hold-cleanup": consume,
  };
  const transport: PreviewCacheTaskTransport = {
    keys: async () => {
      calls.push("keys");
      return signer.publicKey;
    },
    mintIdToken: () => Effect.die("unexpected mint"),
    send: () => Effect.die("unexpected callback"),
  };
  const input = {
    ...inputFor(),
    deployment: { id: own.deploymentId, origin },
    env: {
      ...envFor(own),
      WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256: sha256Hex(origin),
    },
  };
  return { input, transport, consumers, calls };
};
type Fixture = ReturnType<typeof fixture>;
const build = ({ input, transport, consumers }: Fixture) =>
  HttpRouter.toWebHandler(previewTaskWorker(input, transport, consumers), {
    disableLogger: true,
  });

test("bind every route together before reporting ready", async () => {
  const world = fixture();
  const worker = build(world);
  try {
    Reflect.deleteProperty(world.consumers, paid);
    world.input.deployment.origin = "https://changed.vercel.app";
    world.input.env.WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256 = sha256Hex(
      "https://changed.vercel.app"
    );
    Reflect.set(
      world.input.env,
      "WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN",
      origin
    );
    expect((await worker.handler(health())).status).toBe(200);
    expect((await worker.handler(taskRequest(paid))).status).toBe(200);
    expect(world.calls).toEqual(["keys", paid]);
  } finally {
    await worker.dispose();
  }
});

const failures: [string, (world: Fixture) => void][] = [
  [
    "an absent consumer",
    ({ consumers }) => {
      Reflect.deleteProperty(consumers, paid);
    },
  ],
  [
    "a consumer that is not callable",
    ({ consumers }) => {
      Reflect.set(consumers, paid, {});
    },
  ],
  [
    "a hidden consumer",
    ({ consumers }) => {
      Object.defineProperty(consumers, paid, { enumerable: false });
    },
  ],
  [
    "a consumer accessor",
    ({ consumers, calls }) => {
      Object.defineProperty(consumers, paid, {
        get() {
          calls.push("getter");
          return null;
        },
      });
    },
  ],
  [
    "another cache callback",
    ({ consumers }) => {
      Reflect.set(consumers, cache, consumers[paid]);
    },
  ],
  [
    "the production campaign topic",
    ({ consumers }) => {
      Reflect.set(consumers, "workspace-email-campaign-send", consumers[paid]);
    },
  ],
  [
    "a foreign worker",
    ({ input }) => {
      Reflect.set(input.env, "K_SERVICE", "workspace-tasks-nightly");
    },
  ],
  [
    "an unexpected frontend",
    ({ input }) => {
      input.deployment.origin = "https://other.vercel.app";
    },
  ],
  [
    "no callback origin fingerprint",
    ({ input }) => {
      Reflect.deleteProperty(
        input.env,
        "WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256"
      );
    },
  ],
  [
    "another frontend's callback origin fingerprint",
    ({ input }) => {
      input.env.WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256 = sha256Hex(
        "https://other.vercel.app"
      );
    },
  ],
  [
    "a raw frontend origin beside the fingerprint",
    ({ input }) => {
      Reflect.set(
        input.env,
        "WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN",
        origin
      );
    },
  ],
  [
    "no key source",
    ({ transport }) => {
      Reflect.deleteProperty(transport, "keys");
    },
  ],
  [
    "no token source",
    ({ transport }) => {
      Reflect.deleteProperty(transport, "mintIdToken");
    },
  ],
  [
    "no callback transport",
    ({ transport }) => {
      Reflect.deleteProperty(transport, "send");
    },
  ],
];
test.each(failures)(
  "keep every task route unavailable with %s",
  async (_, breakBinding) => {
    const world = fixture();
    breakBinding(world);
    const worker = build(world);
    try {
      for (const request of [
        health(),
        ...previewQueueTopics.map((topic) => taskRequest(topic)),
      ]) {
        const response = await worker.handler(request);
        expect(response.status).toBe(503);
        expect(await response.text()).toBe("");
        expect(request.bodyUsed).toBe(false);
      }
      expect(world.calls).toEqual([]);
    } finally {
      await worker.dispose();
    }
  }
);

test("a healthy preview task worker never handles cron or production-only topics", async () => {
  const world = fixture();
  const worker = build(world);
  try {
    expect((await worker.handler(health())).status).toBe(200);
    for (const { handlerPath } of workspaceScheduleContracts) {
      const request = new Request(`https://worker.invalid${handlerPath}`);
      expect((await worker.handler(request)).status).toBe(404);
    }
    const allowed = new Set<string>(previewQueueTopics);
    for (const { topic, handlerPath } of workspaceQueueContracts) {
      if (allowed.has(topic)) continue;
      const request = new Request(`https://worker.invalid${handlerPath}`, {
        method: "POST",
        body: "{}",
      });
      expect((await worker.handler(request)).status).toBe(404);
      expect(request.bodyUsed).toBe(false);
    }
    expect(world.calls).toEqual([]);
  } finally {
    await worker.dispose();
  }
});
