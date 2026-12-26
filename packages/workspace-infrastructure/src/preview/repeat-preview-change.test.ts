import { expect, test } from "bun:test";
import {
  previewQueueTopics,
  previewRolloutOrder,
} from "@deskohub/workspace-cloud-run/preview-environment";

const { anotherChange } = await import(
  new URL("./repeat-preview-change.test-utils.mjs", import.meta.url).href
);
const { independentReopenings, afterMoves } = await import(
  new URL("./reopen-updated-preview.test-utils.mjs", import.meta.url).href
);
const {
  closeSupersededApi,
  withdrawSupersededFrontend,
  retireSupersededQueue,
  inspectSupersededPreview,
} = await import(new URL("./change-preview-head.mjs", import.meta.url).href);
const { reopenUpdatedPreview, verifyUpdatedPreview } = await import(
  new URL("./reopen-updated-preview.mjs", import.meta.url).href
);

const { shutdownOf } = await import(
  new URL("./updated-shutdown.test-utils.mjs", import.meta.url).href
);
const { verifyClosedPreviewDrain } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/drain-controller.mjs",
    import.meta.url
  ).href
);
const { handoffFixture } = await import(
  new URL("./preview-change-handoff.test-utils.mjs", import.meta.url).href
);
const { handoffPreviewApproval } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/preview-change-handoff.mjs",
    import.meta.url
  ).href
);

test("rotate a published preview a second time under a new review, preserving the original deployment and revision proofs", async () => {
  const ready = await independentReopenings("publishing");
  const second = ready();
  const current = await anotherChange(second);
  const { input, previous, desired } = current;
  expect(current.approval.head_sha).toBe(previous.version.head_sha);
  const established = structuredClone(second.progress("publishing"));
  const old = structuredClone(second.journal);
  const refuse = async (overrides = {}) => {
    expect(
      (await withdrawSupersededFrontend({ ...input, ...overrides })).state
    ).toBe("unknown");
    expect(current.writes).toEqual([]);
    expect(current.held).toEqual([]);
  };
  await refuse({
    changeAccessToken: undefined,
    progressAccessToken: undefined,
  });
  await refuse({ changeAccessToken: undefined });
  await refuse({ progressAccessToken: undefined });
  await refuse({ changeAccessToken: input.progressAccessToken });
  const image = second.progress("image");
  const saved = image.live;
  image.live = undefined;
  await refuse();
  image.live = saved;
  expect(await withdrawSupersededFrontend(input)).toEqual({
    state: "frontend-withdrawn",
  });
  expect(await closeSupersededApi(input)).toEqual({ state: "api-closed" });
  for (const topic of previewQueueTopics) {
    expect(await retireSupersededQueue(input)).toEqual({
      state: "enqueue-revoked",
      topic,
    });
  }
  expect(await inspectSupersededPreview(input)).toMatchObject({
    state: "previous-drained",
    previous_head_sha: previous.version.head_sha,
  });
  const attempted = handoffFixture(current);
  expect(
    (
      await handoffPreviewApproval({
        ...attempted.options,
        approvalWriterToken: input.progressAccessToken,
      })
    ).state
  ).toBe("unknown");
  expect(attempted.changes).toEqual([]);
  expect(attempted.approvals).toEqual([]);
  const third = await afterMoves(current);
  const latest = third.sample.evidence.change.entry;
  expect(latest.schema).toBe("workspace-preview-change/v4");
  const prior = second.sample.evidence.change.entry;
  expect(latest.previous_callback_origin_digest).toBe(
    prior.callback_origin_digest
  );
  expect(latest.callback_origin_digest).not.toBe(prior.callback_origin_digest);
  expect(latest.callback_origin_digest).not.toBe(
    prior.previous_callback_origin_digest
  );
  expect(latest.previous_publication_digest).toMatch(/^[a-f0-9]{64}$/);
  expect(second.sample.evidence.change.entry.schema).toBe(
    "workspace-preview-change/v3"
  );
  expect(third.patches.map(({ role }: { role: string }) => role)).toEqual([
    ...previewRolloutOrder,
  ]);
  for (const role of previewRolloutOrder)
    expect(third.live(role).service.generation).toBe("3");
  for (const step of ["api-access", "frontend-access", "publishing"]) {
    expect(await reopenUpdatedPreview(third.options)).toEqual({
      state: "access-restored",
      step,
    });
  }
  expect(await verifyUpdatedPreview(third.readonly)).toEqual({
    state: "updated",
  });
  expect(second.journal).toEqual(old);
  expect(second.progress("publishing")).toEqual(established);
  expect(
    third.sample.evidence.chain.history.map(
      ({ head_sha }: { head_sha: string }) => head_sha
    )
  ).toEqual([
    second.prior.previous.version.head_sha,
    previous.version.head_sha,
  ]);
  expect(third.sample.evidence.next.bindings.rollout.head_sha).toBe(
    desired.version.head_sha
  );
  expect(third.old.size).toBe(2 * previewRolloutOrder.length);
  const changed = second.progress("publishing").live;
  const generation = changed.generation;
  changed.generation = "73921000000001";
  expect((await verifyUpdatedPreview(third.readonly)).state).toBe("unknown");
  changed.generation = generation;
  expect(await verifyUpdatedPreview(third.readonly)).toEqual({
    state: "updated",
  });
  const shutdown = shutdownOf(third);
  await shutdown.drain();
  shutdown.close(true);
  expect(await verifyClosedPreviewDrain(shutdown.options)).toEqual({
    state: "verified",
    merged: true,
    database: "absent",
  });
  changed.generation = "73921000000001";
  expect((await verifyClosedPreviewDrain(shutdown.options)).state).toBe(
    "unknown"
  );
}, 180000);

test("do not withdraw a published preview for a tag collision with the first head or a reused deployment", async () => {
  const ready = await independentReopenings("publishing");
  const check = async (head: string, overrideId: string) => {
    const serving = ready();
    const previous = serving.prior.run.candidate.run;
    Object.assign(previous, { status: "in_progress", conclusion: null });
    const scenario = await anotherChange(serving, head, overrideId);
    const { input, held, writes, approvals, decision } = scenario;
    expect(decision.approval.head_sha).toBe(head);
    expect(decision.approval.vercel_deployment_id).toBe(overrideId);
    expect((await withdrawSupersededFrontend(input)).state).toBe("unknown");
    expect(approvals).toEqual([]);
    expect(held).toEqual([]);
    expect(writes).toEqual([]);
  };
  const initial = ready().prior.approval;
  await check(
    initial.head_sha.slice(0, 16) + "9".repeat(24),
    "dpl_newdeployment"
  );
  await check("d".repeat(40), initial.vercel_deployment_id);
}, 90000);
