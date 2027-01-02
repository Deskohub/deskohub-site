import { expect, mock, test } from "bun:test";
import { inspect } from "node:util";
import { CampaignUnsubscribeToken } from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { redirect } from "next/navigation";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { originOf } from "./preview-cache-receiver.test-utils";
import { bootWorld, recordsFor } from "./preview-frontend-bootstrap.test-utils";
import { createPreviewFrontendHost } from "./preview-frontend-host.server";
import {
  conflictingAmbientConfig,
  makeGate,
  requestFixtures,
} from "./preview-frontend-request.test-utils";
import { own, sibling, updated } from "./preview-frontend-session.test-utils";
import {
  bindingFor,
  previewCaller,
} from "./preview-frontend-startup.test-utils";
import { withWorkspaceRpcClient } from "./workspace-rpc-client.server";

const { disposables } = requestFixtures();

const openHost = (
  expected = own,
  records = recordsFor(bindingFor(expected))
) => {
  const world = bootWorld(expected, records);
  const requestRecord = mock(
    (...args: Parameters<typeof world.dependencies.requestRecord>) =>
      world.dependencies.requestRecord(...args)
  );
  const host = createPreviewFrontendHost(world.input, {
    ...world.dependencies,
    requestRecord: Object.assign(requestRecord, { preconnect: () => {} }),
  });
  disposables.push(async () => {
    await host.close();
    await world.dispose();
  });
  const request = () =>
    new Request(`${originOf(expected)}/api/customer/account`);
  return { host, world, records, requestRecord, request };
};

// The backend an ordinary request handler reaches, with ambient settings that
// would select a different one.
const unsubscribe = (token: string) =>
  runWorkspaceEffect("test.previewHost.rpc")(
    withWorkspaceRpcClient(previewCaller, undefined, (client) =>
      client.unsubscribeOneClick({
        token: CampaignUnsubscribeToken.make(token),
      })
    ).pipe(Effect.provide(conflictingAmbientConfig))
  );

const refusal = {
  _tag: "PreviewBackendUnavailable",
  reason: "authorization",
} as const;

/** Holds each record read until the test releases it. */
const holdRecordRead = ({
  requestRecord,
  world,
}: ReturnType<typeof openHost>) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  requestRecord.mockImplementationOnce(async (url, init) => {
    started.resolve();
    await release.promise;
    return world.dependencies.requestRecord(url, init);
  });
  return { started: started.promise, release: release.resolve };
};

test("the first requests wait for one shared startup, and later requests reuse it", async () => {
  const opened = openHost();
  const { host, world, requestRecord, request } = opened;
  const read = holdRecordRead(opened);
  const entered: string[] = [];
  const handle = (name: string) =>
    host.run(request(), () => {
      entered.push(name);
      return unsubscribe(name);
    });
  expect(world.stages).toEqual([]);

  const waiting = [handle("first"), handle("second")];
  await read.started;
  const joined = handle("joined");
  // Any handler that didn't wait would have entered by the next macrotask.
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(entered).toEqual([]);
  expect(world.envelopes).toEqual([]);

  read.release();
  expect(await Promise.all([...waiting, joined])).toEqual([
    "withdrawn",
    "withdrawn",
    "withdrawn",
  ]);
  expect(await handle("later")).toBe("withdrawn");
  expect(requestRecord).toHaveBeenCalledTimes(1);
  expect(world.api.unsubscribed.toSorted()).toEqual([
    "first",
    "joined",
    "later",
    "second",
  ]);
});

test("a failed startup refuses every waiting request privately, and the next request starts again", async () => {
  const { host, world, requestRecord, request } = openHost();
  const started = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<void>();
  requestRecord.mockImplementationOnce(async () => {
    started.resolve();
    await fail.promise;
    throw new Error("synthetic-private-detail");
  });
  const use = mock(() => unsubscribe("restored"));

  const waiting = [host.run(request(), use), host.run(request(), use)];
  await started.promise;
  const settled = Promise.allSettled([...waiting, host.run(request(), use)]);
  fail.resolve();
  for (const result of await settled) {
    expect(result).toMatchObject({ status: "rejected", reason: refusal });
    expect(inspect(result, { depth: null })).not.toContain(
      "synthetic-private-detail"
    );
  }
  expect(requestRecord).toHaveBeenCalledTimes(1);
  expect(use).not.toHaveBeenCalled();
  expect(world.envelopes).toEqual([]);

  expect(await host.run(request(), use)).toBe("withdrawn");
  expect(requestRecord).toHaveBeenCalledTimes(2);
  expect(world.api.unsubscribed).toEqual(["restored"]);
});

test("another deployment's record never serves a request, and the host's own record still can", async () => {
  const { host, world, records, request } = openHost();
  const version = records.versions.values().next().value;
  if (!version) throw new Error("Missing synthetic storage version");
  const use = mock(() => unsubscribe("own-record"));

  for (const other of [sibling, updated]) {
    version.bytes = bindingFor(other);
    await expect(host.run(request(), use)).rejects.toMatchObject(refusal);
  }
  expect(use).not.toHaveBeenCalled();
  expect(world.envelopes).toEqual([]);

  version.bytes = bindingFor(own);
  expect(await host.run(request(), use)).toBe("withdrawn");
});

test("the host keeps the settings and providers it was created with", async () => {
  const world = bootWorld(own, recordsFor(bindingFor(own)));
  const host = createPreviewFrontendHost(world.input, world.dependencies);
  disposables.push(async () => {
    await host.close();
    await world.dispose();
  });
  const replaced = mock(() => {
    throw new Error("replaced after creation");
  });
  Object.assign(world.input.env, {
    VERCEL_DEPLOYMENT_ID: sibling.deploymentId,
    VERCEL_GIT_PULL_REQUEST_ID: String(sibling.prNumber),
    VERCEL_URL: new URL(originOf(sibling)).host,
  });
  Object.assign(world.dependencies, {
    requestRecord: replaced,
    getSubjectToken: replaced,
    sendApi: replaced,
  });

  const served = await host.run(
    new Request(`${originOf(own)}/api/customer/account`),
    () => unsubscribe("original-settings")
  );
  expect(served).toBe("withdrawn");
  expect(replaced).not.toHaveBeenCalled();
});

test("unusable settings refuse each request without contacting a provider", async () => {
  const world = bootWorld(own, recordsFor(bindingFor(own)));
  world.input.env.VERCEL_GIT_PULL_REQUEST_ID = "";
  const host = createPreviewFrontendHost(world.input, world.dependencies);
  disposables.push(async () => {
    await host.close();
    await world.dispose();
  });
  // Correcting the caller's copy later cannot revive this host.
  world.input.env.VERCEL_GIT_PULL_REQUEST_ID = String(own.prNumber);
  const use = mock(async () => "entered");

  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(
      host.run(new Request(originOf(own)), use)
    ).rejects.toMatchObject(refusal);
  }
  expect(use).not.toHaveBeenCalled();
  expect(world.stages).toEqual([]);
});

test("a different origin cannot start a cold deployment or obtain its identity", async () => {
  const { host, world, requestRecord } = openHost();
  const use = mock(async () => "entered");
  for (const origin of [
    originOf(sibling),
    originOf(updated),
    originOf(own).replace("https:", "http:"),
  ]) {
    await expect(host.run(new Request(origin), use)).rejects.toMatchObject(
      refusal
    );
  }
  expect(use).not.toHaveBeenCalled();
  expect(world.stages).toEqual([]);
  expect(requestRecord).not.toHaveBeenCalled();
});

test("a request that changes deployment during its record read cannot enter", async () => {
  const opening = openHost();
  const { host, request, requestRecord, world } = opening;
  const read = holdRecordRead(opening);
  const original = request();
  const use = mock(async () => "entered");
  const pending = host.run(original, use);
  try {
    await read.started;
    Object.defineProperty(original, "url", { value: originOf(sibling) });
  } finally {
    read.release();
  }
  await expect(pending).rejects.toMatchObject(refusal);
  expect(use).not.toHaveBeenCalled();
  expect(world.envelopes).toEqual([]);
  expect(await host.run(request(), use)).toBe("entered");
  expect(requestRecord).toHaveBeenCalledTimes(1);
});

test("a replacement and a sibling serve overlapping requests apart and refuse each other's", async () => {
  const records = recordsFor(
    ...[own, updated, sibling].map((target) => bindingFor(target))
  );
  const original = openHost(own, records);
  const replacement = openHost(updated, records);
  const other = openHost(sibling, records);
  const switched = mock(async () => "entered");
  const waitForOverlap = makeGate();

  const serve = (current: typeof original, name: string) =>
    current.host.run(current.request(), async () => {
      await waitForOverlap();
      await expect(
        other.host.run(other.request(), switched)
      ).rejects.toMatchObject(refusal);
      // A nested call to the same host keeps this request's deployment.
      await current.host.run(current.request(), () =>
        unsubscribe(`${name}-nested`)
      );
      return unsubscribe(name);
    });
  expect(
    await Promise.all([
      serve(original, "original"),
      serve(replacement, "replacement"),
    ])
  ).toEqual(["withdrawn", "withdrawn"]);
  expect(original.world.api.unsubscribed).toEqual([
    "original-nested",
    "original",
  ]);
  expect(replacement.world.api.unsubscribed).toEqual([
    "replacement-nested",
    "replacement",
  ]);

  await expect(
    original.host.run(replacement.request(), switched)
  ).rejects.toMatchObject(refusal);
  expect(switched).not.toHaveBeenCalled();
  expect(other.world.stages).toEqual([]);
  expect(other.requestRecord).not.toHaveBeenCalled();
  expect(other.world.envelopes).toEqual([]);

  // Retiring the original leaves its replacement serving.
  await original.host.close();
  expect(
    await replacement.host.run(replacement.request(), () =>
      unsubscribe("after-retirement")
    )
  ).toBe("withdrawn");
});

test("a handler's value, redirect and errors reach the caller unchanged", async () => {
  const { host, requestRecord, request } = openHost();
  const response = new Response("served");
  expect(await host.run(request(), async () => response)).toBe(response);

  const failure = new Error("handler failed");
  await expect(host.run(request(), () => Promise.reject(failure))).rejects.toBe(
    failure
  );
  await expect(
    host.run(request(), () => {
      throw failure;
    })
  ).rejects.toBe(failure);

  let navigation: unknown;
  await expect(
    host.run(request(), async () => {
      try {
        return redirect("/account");
      } catch (error) {
        navigation = error;
        throw error;
      }
    })
  ).rejects.toMatchObject({
    digest: expect.stringContaining("NEXT_REDIRECT"),
  });
  const thrown = await host
    .run(request(), () => Promise.reject(navigation))
    .catch((error) => error);
  expect(thrown).toBe(navigation);

  expect(requestRecord).toHaveBeenCalledTimes(1);
});

test("work left over from a finished request can't reach a backend or enter again", async () => {
  const { host, world, request } = openHost();
  const responded = Promise.withResolvers<void>();
  const reentered = mock(async () => "entered");
  const cold = openHost();

  const { late } = await host.run(request(), async () => ({
    late: responded.promise.then(() =>
      Promise.allSettled([
        unsubscribe("late"),
        host.run(request(), reentered),
        cold.host.run(cold.request(), reentered),
      ])
    ),
  }));
  responded.resolve();
  for (const result of await late) {
    expect(result).toMatchObject({ status: "rejected", reason: refusal });
  }
  expect(reentered).not.toHaveBeenCalled();
  expect(cold.world.stages).toEqual([]);
  expect(cold.requestRecord).not.toHaveBeenCalled();
  expect(world.api.unsubscribed).toEqual([]);

  expect(await host.run(request(), () => unsubscribe("next"))).toBe(
    "withdrawn"
  );
});

test("a closed host refuses its open request and every later one", async () => {
  const { host, world, requestRecord, request } = openHost();
  const use = mock(async () => "entered");

  await host.run(request(), async () => {
    await unsubscribe("before-close");
    await host.close();
    await expect(unsubscribe("after-close")).rejects.toMatchObject(refusal);
  });
  await host.close();

  await expect(host.run(request(), use)).rejects.toMatchObject(refusal);
  expect(use).not.toHaveBeenCalled();
  expect(requestRecord).toHaveBeenCalledTimes(1);
  expect(world.api.unsubscribed).toEqual(["before-close"]);
});

test("closing before the first request is final and contacts no provider", async () => {
  const { host, world, request } = openHost();
  const use = mock(async () => "entered");
  await host.close();
  await host.close();

  await expect(host.run(request(), use)).rejects.toMatchObject(refusal);
  expect(use).not.toHaveBeenCalled();
  expect(world.stages).toEqual([]);
});

test("closing during startup refuses the requests waiting for it", async () => {
  const opened = openHost();
  const { host, world, request } = opened;
  const read = holdRecordRead(opened);
  const use = mock(async () => "entered");

  const settled = Promise.allSettled([
    host.run(request(), use),
    host.run(request(), use),
  ]);
  await read.started;
  await host.close();
  read.release();
  for (const result of await settled) {
    expect(result).toMatchObject({ status: "rejected", reason: refusal });
  }
  await expect(host.run(request(), use)).rejects.toMatchObject(refusal);
  expect(use).not.toHaveBeenCalled();
  expect(world.envelopes).toEqual([]);
});
