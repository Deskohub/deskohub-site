import { describe, expect, test } from "bun:test";
import { previewEnvironmentState } from "@deskohub/workspace-cloud-run/preview-environment";
import { previewAction } from "./preview-environment.test-utils";
import {
  registryOf,
  syntheticSandbox,
} from "./preview-registry-retirement.test-utils";
import { syntheticStorage } from "./preview-registry-state.test-utils";

const { foundationProvider } = await import(
  new URL("./foundation-deploy.test-utils.mjs", import.meta.url).href
);
const { createRequestedFoundation } = await import(
  new URL("./create-requested-foundation.mjs", import.meta.url).href
);
const { drainFixture } = await import(
  new URL("./preview-drain.test-utils.mjs", import.meta.url).href
);
const { changeFixture } = await import(
  new URL("./preview-change.test-utils.mjs", import.meta.url).href
);
const { queueRemovalFixture } = await import(
  new URL("./preview-queue-removal.test-utils.mjs", import.meta.url).href
);
const { installedShutdown } = await import(
  new URL("./installed-shutdown.test-utils.mjs", import.meta.url).href
);
const { setup } = await previewAction("provider-inventory.test-utils");
const { accessToken: journalAccessToken, encode } = await previewAction(
  "drain-receipt.test-utils"
);

const bucket = previewEnvironmentState.bucket;
const uploadUrl = (name: string, match?: string) => {
  const url = new URL(
    `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o`
  );
  url.searchParams.set("uploadType", "media");
  url.searchParams.set("name", name);
  if (match !== undefined) url.searchParams.set("ifGenerationMatch", match);
  return url.href;
};
const objectUrl = (name: string, match?: string) => {
  const url = new URL(
    `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(name)}`
  );
  if (match !== undefined) url.searchParams.set("ifGenerationMatch", match);
  return url.href;
};
const journalReadInit = () => ({
  method: "GET",
  redirect: "error" as const,
  headers: { Authorization: `Bearer ${journalAccessToken}` },
  signal: new AbortController().signal,
});
const journalUploadInit = (body: Uint8Array) => ({
  method: "POST",
  redirect: "error" as const,
  headers: { Authorization: `Bearer ${journalAccessToken}` },
  body,
  signal: new AbortController().signal,
});

describe("syntheticStorage retention mode", () => {
  test("retains full request history by default for direct state-store tests", async () => {
    const storage = syntheticStorage(bucket);
    const controller = new AbortController();
    const res = await storage.request(uploadUrl("stack/stage/row.json", "0"), {
      method: "POST",
      body: '{"status":"created"}',
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(storage.calls).toHaveLength(1);
    expect(storage.calls[0]?.method).toBe("POST");
    expect(storage.calls[0]?.init.signal).toBe(controller.signal);
    expect(storage.calls[0]?.init.body).toBe('{"status":"created"}');
  });

  test("intercepts requests and enforces generations without storing the requests", async () => {
    const storage = syntheticStorage(bucket, { recordCalls: false });
    const seen: Array<{ method: string; hasSignal: boolean; body?: unknown }> =
      [];
    storage.intercept((call) => {
      seen.push({
        method: call.method,
        hasSignal: call.init.signal !== undefined,
        body: call.init.body,
      });
      if (call.url.searchParams.get("name") === "intercepted.json") {
        return new Response(null, { status: 204 });
      }
      return undefined;
    });

    const controller = new AbortController();
    await storage.request(uploadUrl("intercepted.json"), {
      method: "POST",
      body: "skip",
      signal: controller.signal,
    });
    expect(storage.objects.has("intercepted.json")).toBe(false);

    const created = await storage.request(
      uploadUrl("stack/stage/row.json", "0"),
      {
        method: "POST",
        body: '{"status":"created"}',
        signal: controller.signal,
      }
    );
    expect(created.status).toBe(200);
    const stored = storage.objects.get("stack/stage/row.json");
    expect(stored?.text).toBe('{"status":"created"}');
    const generation = stored?.generation ?? "";
    expect(generation.length).toBeGreaterThan(0);
    expect(await created.json()).toEqual({
      bucket,
      name: "stack/stage/row.json",
      generation,
    });

    const conflict = await storage.request(
      uploadUrl("stack/stage/row.json", "0"),
      { method: "POST", body: '{"status":"stale"}' }
    );
    expect(conflict.status).toBe(412);

    const read = await storage.request(objectUrl("stack/stage/row.json"), {
      method: "GET",
      signal: controller.signal,
    });
    expect(read.status).toBe(200);
    expect(await read.text()).toBe('{"status":"created"}');

    const removed = await storage.request(
      objectUrl("stack/stage/row.json", generation),
      { method: "DELETE", signal: controller.signal }
    );
    expect(removed.status).toBe(204);
    expect(storage.objects.has("stack/stage/row.json")).toBe(false);

    expect(() => storage.calls).toThrow("Request history was not recorded");
    expect(seen).toEqual([
      { method: "POST", hasSignal: true, body: "skip" },
      { method: "POST", hasSignal: true, body: '{"status":"created"}' },
      { method: "POST", hasSignal: false, body: '{"status":"stale"}' },
      { method: "GET", hasSignal: true, body: undefined },
      { method: "DELETE", hasSignal: true, body: undefined },
    ]);
  });
});

describe("foundationProvider and initialServiceSandbox retention mode", () => {
  test("recording only writes preserves the foundation, hooks and observation count", async () => {
    const full = foundationProvider();
    const fullRun = full.forPr(setup(), 1);
    expect((await createRequestedFoundation(fullRun.options)).state).toBe(
      "foundation-created"
    );
    expect(full.calls.length).toBeGreaterThan(0);
    expect(full.storage.calls.length).toBeGreaterThan(0);
    expect(full.writes.length).toBeGreaterThan(0);
    expect(full.callCount()).toBe(full.calls.length);

    const low = foundationProvider({ recordCalls: false });
    const hookOrder: string[] = [];
    const lowRun = low.forPr(
      setup(),
      1,
      (call: { method: string }) => {
        if (hookOrder.length < 4) hookOrder.push(`fault:${call.method}`);
      },
      (call: { method: string }) => {
        if (hookOrder.length < 4) hookOrder.push(`after:${call.method}`);
      }
    );
    expect((await createRequestedFoundation(lowRun.options)).state).toBe(
      "foundation-created"
    );
    expect(() => low.calls ?? []).toThrow("Request history was not recorded");
    expect(() => low.storage.calls).toThrow("Request history was not recorded");
    expect(low.writes.length).toBe(full.writes.length);
    expect(low.callCount()).toBe(full.callCount());
    expect(low.storage.objects.size).toBe(full.storage.objects.size);
    expect(hookOrder.slice(0, 2)).toEqual(["fault:GET", "after:GET"]);
  });
});

describe("syntheticSandbox retention mode", () => {
  test("both modes create the registry and its state row and honor intercepts", async () => {
    const full = syntheticSandbox([1]);
    await full.create(1);
    expect(full.storage.calls.length).toBeGreaterThan(0);
    expect(full.google.length).toBeGreaterThan(0);

    const low = syntheticSandbox([1], { recordCalls: false });
    const interceptedMethods: string[] = [];
    low.intercept((call) => {
      interceptedMethods.push(call.method);
      return undefined;
    });
    await low.create(1);
    const { url, rowKey, registry } = registryOf(1);
    const read = await low.request(url, { method: "GET" });
    expect(read.status).toBe(200);
    expect(() => low.storage.calls).toThrow("Request history was not recorded");
    expect(() => low.google).toThrow("Request history was not recorded");
    expect(low.repositories.has(registry.name)).toBe(true);
    expect(low.storage.objects.has(rowKey)).toBe(true);
    expect(interceptedMethods.length).toBe(full.google.length + 1);
  });
});

describe("drainStorageFixture and journey opt-ins", () => {
  test.each([true, false])(
    "the drain can read storage with recordCalls %s",
    async (recordCalls) => {
      const current = drainFixture({ recordCalls }).forPr(1);
      const response = await current.options.request(
        `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${current.options.receiptAccessToken}`,
          },
        }
      );
      expect(response.status).toBe(200);
      if (recordCalls) expect(current.calls).toHaveLength(1);
      else
        expect(() => current.calls ?? []).toThrow(
          "Request history was not recorded"
        );
    }
  );

  test("change journeys capture writes without keeping every request", async () => {
    const { mock, suite } = changeFixture();
    const run = mock.forPr(suite, 1);
    expect((await createRequestedFoundation(run.options)).state).toBe(
      "foundation-created"
    );
    expect(() => mock.calls ?? []).toThrow("Request history was not recorded");
    expect(() => mock.storage.calls).toThrow(
      "Request history was not recorded"
    );
    expect(mock.writes.length).toBeGreaterThan(0);
    expect(mock.callCount()).toBeGreaterThan(mock.writes.length);
    expect(mock.storage.objects.size).toBeGreaterThan(0);
  });

  test.each([
    ["queue removal", queueRemovalFixture],
    ["installed shutdown", installedShutdown],
  ] as const)(
    "%s keeps upload evidence with a stable journal time",
    async (_, fixture) => {
      const { journals } = fixture();
      const key = "preview-queue-removals/v1/env-1/topic.json";
      const observed = "2026-12-16T12:34:56.789Z";
      const uploaded = await journals.request(
        uploadUrl(key, "0"),
        journalUploadInit(encode({ observed_at: observed }))
      );
      expect(uploaded.status).toBe(200);
      const { generation } = await uploaded.json();
      const metadata = async () => {
        const result = await journals.request(
          objectUrl(key),
          journalReadInit()
        );
        expect(result.status).toBe(200);
        return result.json();
      };
      const first = await metadata();
      expect(first).toMatchObject({ bucket, name: key, generation });
      if (fixture === queueRemovalFixture)
        expect(first.timeCreated).toBe(observed);
      expect(Number.isNaN(Date.parse(first.timeCreated))).toBe(false);
      expect(await metadata()).toEqual(first);
      expect(journals.uploads()).toHaveLength(1);
      expect(journals.uploads()[0]?.url.searchParams.get("name")).toBe(key);
      expect(() => journals.calls).toThrow("Request history was not recorded");
    }
  );
});
