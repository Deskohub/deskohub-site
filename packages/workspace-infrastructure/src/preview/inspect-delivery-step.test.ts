import { expect, test } from "bun:test";
import { previewDeliverySteps } from "@deskohub/workspace-cloud-run/preview-environment";
import { previewAction } from "./preview-environment.test-utils";
import {
  onLastRead,
  type TransportCall,
} from "./preview-review-observations.test-utils";

const { inspectPreviewDeliveryStep } = await previewAction(
  "inspect-delivery-step"
);
const { assertSafeDeliveryStepOutput, deliveryStepReaderInput } = await import(
  new URL("./inspect-delivery-step.test-utils.mjs", import.meta.url).href
);
const { observeClosureTransport } = await import(
  new URL("./preview-review.test-utils.mjs", import.meta.url).href
);
const { deliveryFixture } = await import(
  new URL("./delivery-progress.test-utils.mjs", import.meta.url).href
);
const { installedRetirement } = await import(
  new URL("./installed-retirement.test-utils.mjs", import.meta.url).href
);
const { updatedDelivery } = await import(
  new URL("./updated-delivery.test-utils.mjs", import.meta.url).href
);
const { retireNextPreviewDelivery } = await import(
  new URL("./retire-preview-delivery.mjs", import.meta.url).href
);
const { registryFixture } = await import(
  new URL("./registry-finalization.test-utils.mjs", import.meta.url).href
);
const { retirePreviewRegistry } = await import(
  new URL("./retire-preview-registry.mjs", import.meta.url).href
);

const refused = { state: "unknown", reason: "delivery-step-unverified" };
const timeout = 240000;

type DeliverySource = {
  request: (target: string, init?: RequestInit) => Promise<Response>;
  verifyPublishersStopped: (
    permission: Record<string, string>
  ) => Promise<boolean>;
};

async function inspectReadOnly(
  source: DeliverySource,
  onRead?: (call: TransportCall) => Response | undefined
) {
  const transport = observeClosureTransport(source.request, onRead);
  const stops: Record<string, string>[] = [];
  const input = deliveryStepReaderInput(source, {
    request: transport.request,
    verifyPublishersStopped: async (permission: Record<string, string>) => {
      expect(Object.isFrozen(permission)).toBe(true);
      stops.push(permission);
      return source.verifyPublishersStopped(permission);
    },
  });
  const result = await inspectPreviewDeliveryStep(input);
  assertSafeDeliveryStepOutput(result);
  expect(transport.writes).toBeEmpty();
  return { result, transport, stops };
}

test(
  "advises every standalone delivery step through review-registry and refuses after registry removal",
  async () => {
    const fixture = await deliveryFixture(undefined, 1, true);
    const { options, pair, writes } = fixture;
    const closure = { merged: true, database: "absent" };

    for (const [index, step] of previewDeliverySteps.entries()) {
      const writesBefore = writes.length;
      const { result, stops } = await inspectReadOnly(options);
      expect(result, step.id).toEqual({
        state: "retire-delivery-step",
        step: step.id,
        ...closure,
      });
      expect(stops.length).toBeGreaterThanOrEqual(3);
      expect(writes).toHaveLength(writesBefore);

      expect(await retireNextPreviewDelivery(options), step.id).toEqual({
        state: "delivery-retired",
        step: step.id,
      });
      expect(writes).toHaveLength(index + 1);
    }

    // At the last delivery boundary, advise review-registry with zero writes.
    const boundary = await inspectReadOnly(options);
    expect(boundary.result).toEqual({
      state: "review-registry",
      ...closure,
    });
    expect(writes).toHaveLength(previewDeliverySteps.length);

    // Tampered completion digest at the last step refuses cleanly.
    const lastCompletion = pair(
      previewDeliverySteps.at(-1)?.id,
      "completion"
    ).live;
    const savedBytes = lastCompletion.bytes;
    const parsed = JSON.parse(new TextDecoder().decode(savedBytes));
    lastCompletion.bytes = new TextEncoder().encode(
      JSON.stringify({ ...parsed, after_digest: "a".repeat(64) })
    );
    expect((await inspectReadOnly(options)).result).toEqual(refused);
    lastCompletion.bytes = savedBytes;

    // A started image-repository intent refuses cleanly.
    const repoIntent = pair("image-repository", "intent");
    repoIntent.live = {
      generation: "701",
      bytes: savedBytes,
    };
    expect((await inspectReadOnly(options)).result).toEqual(refused);
    repoIntent.live = undefined;

    // Clean boundary still advises review-registry.
    expect((await inspectReadOnly(options)).result).toEqual({
      state: "review-registry",
      ...closure,
    });
  },
  timeout
);

test(
  "refuses after registry removal completes and never claims registry or cleanup complete",
  async () => {
    const fixture = await registryFixture({ merged: true });
    const { options } = fixture;

    // Before registry removal, delivery inspection advises review-registry.
    const before = await inspectReadOnly(options);
    expect(before.result).toEqual({
      state: "review-registry",
      merged: true,
      database: "absent",
    });

    // After registry removal completes, delivery inspection must refuse.
    expect(await retirePreviewRegistry(options)).toEqual({
      state: "registry-retired",
    });
    const after = await inspectReadOnly(options);
    expect(after.result).toEqual(refused);
  },
  timeout
);

test(
  "advises every installed delivery step including record retirement through review-registry without secret access",
  async () => {
    const fixture = await installedRetirement(false);
    const { options, record, writes } = fixture;
    const closure = { merged: false, database: "present" };

    const expectStep = async (step: string) => {
      const writesBefore = writes.length;
      const { result } = await inspectReadOnly(options);
      expect(result, step).toEqual({
        state: "retire-delivery-step",
        step,
        ...closure,
      });
      expect(writes).toHaveLength(writesBefore);
    };

    // Omitting bindingJournalToken refuses before record-frontend.
    const withoutBinding = deliveryStepReaderInput(options);
    delete withoutBinding.bindingJournalToken;
    expect(await inspectPreviewDeliveryStep(withoutBinding)).toEqual(refused);

    // 1. record-frontend
    await expectStep("record-frontend");
    expect(await retireNextPreviewDelivery(options)).toEqual({
      state: "delivery-retired",
      step: "record-frontend",
    });

    // 2. Delivery steps with record-services & record-container before database-access
    for (const { id } of previewDeliverySteps) {
      if (id === "database-access") {
        await expectStep("record-services");
        expect(await retireNextPreviewDelivery(options)).toEqual({
          state: "delivery-retired",
          step: "record-services",
        });
        await expectStep("record-container");
        expect(await retireNextPreviewDelivery(options)).toEqual({
          state: "delivery-retired",
          step: "record-container",
        });
      }
      await expectStep(id);
      expect(await retireNextPreviewDelivery(options)).toEqual({
        state: "delivery-retired",
        step: id,
      });
    }

    // 3. Final boundary advises review-registry, still requiring bindingJournalToken.
    expect((await inspectReadOnly(options)).result).toEqual({
      state: "review-registry",
      ...closure,
    });
    const withoutBindingAtEnd = deliveryStepReaderInput(options);
    delete withoutBindingAtEnd.bindingJournalToken;
    expect(await inspectPreviewDeliveryStep(withoutBindingAtEnd)).toEqual(
      refused
    );
    expect(record.rejected).toBeEmpty();
  },
  timeout
);

test(
  "verifies updated publication history, refuses started intent and mid-flight drift on second pass",
  async () => {
    const fixture = await updatedDelivery(false);
    const { options, actions, current, pair, writes } = fixture;
    const closure = { merged: false, database: "present" };

    // Missing publication tokens refuse.
    const withoutPublication = deliveryStepReaderInput(options);
    delete withoutPublication.changeAccessToken;
    delete withoutPublication.progressAccessToken;
    expect(await inspectPreviewDeliveryStep(withoutPublication)).toEqual(
      refused
    );

    // Tampered previous publication history or missing historical revision refuses.
    const publishedProgress = current.progress("publishing");
    publishedProgress.noncurrent.push("88341");
    expect((await inspectReadOnly(options)).result).toEqual(refused);
    publishedProgress.noncurrent.length = 0;

    const [oldName, oldRevision] = current.old.entries().next().value;
    current.old.delete(oldName);
    expect((await inspectReadOnly(options)).result).toEqual(refused);
    current.old.set(oldName, oldRevision);

    // Baseline check for first step succeeds and records read sequence for drift injection.
    const baseline = await inspectReadOnly(options);
    expect(baseline.result).toEqual({
      state: "retire-delivery-step",
      step: "tasks-worker-invoker",
      ...closure,
    });

    // Mid-flight drift on the last Cloud Run service read refuses cleanly.
    const worker = current.live("tasks-worker").service;
    const savedEtag = worker.etag;
    const driftWorker = onLastRead(
      baseline.transport.calls,
      (call) =>
        call.host === "run.googleapis.com" &&
        call.path.endsWith(`/${worker.name}`),
      () => {
        worker.etag = '"drifted-on-second-pass"';
      }
    );
    expect((await inspectReadOnly(options, driftWorker)).result).toEqual(
      refused
    );
    expect(worker.etag).toBe('"drifted-on-second-pass"');
    worker.etag = savedEtag;

    // Advance two invoker steps, then interrupt tasks-worker-service leaving a started intent.
    for (const step of previewDeliverySteps.slice(0, 2)) {
      expect((await inspectReadOnly(options)).result).toEqual({
        state: "retire-delivery-step",
        step: step.id,
        ...closure,
      });
      expect(await retireNextPreviewDelivery(options)).toEqual({
        state: "delivery-retired",
        step: step.id,
      });
    }

    expect((await inspectReadOnly(options)).result).toEqual({
      state: "retire-delivery-step",
      step: "tasks-worker-service",
      ...closure,
    });

    actions.removed = () => {
      throw new Error("lost operation");
    };
    expect((await retireNextPreviewDelivery(options)).state).toBe("unknown");
    actions.removed = undefined;
    expect(pair("tasks-worker-service", "intent").live).toBeDefined();
    expect(pair("tasks-worker-service", "completion").live).toBeUndefined();

    // Started intent without completion refuses cleanly with zero writes.
    const writesAfterInterrupt = writes.length;
    expect((await inspectReadOnly(options)).result).toEqual(refused);
    expect(writes).toHaveLength(writesAfterInterrupt);
  },
  timeout
);
