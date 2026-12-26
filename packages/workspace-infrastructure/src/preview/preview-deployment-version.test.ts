import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { runOnRealClock } from "../real-clock.test-utils";
import {
  type PreviewDeploymentVersion,
  readPreviewDeploymentVersion,
  unusedPreviewDeploymentVersion,
  writePreviewDeploymentVersion,
} from "./preview-deployment-version";
import {
  addVersionBodyFor,
  addVersionUrlOf,
  createTime,
  deploymentId,
  etag,
  type JsonObject,
  jsonResponse,
  listUrlOf,
  pointUrlOf,
  priorDeploymentId,
  prNumber,
  recordFor,
  recordingRequest,
  siblingDeploymentId,
  syntheticProvider,
  syntheticToken,
  type VersionRequest,
  versionMetadata,
  versionNameOf,
} from "./preview-deployment-version.test-utils";

runOnRealClock();

const name = versionNameOf();
const adderToken = "synthetic-adder";
const expected = {
  version: "1",
  createTime,
  etag,
} satisfies PreviewDeploymentVersion;

const untyped = <Result, Input>(
  fn: (input: never) => Promise<Result>,
  input: Input
): Promise<Result> => Reflect.apply(fn, undefined, [input]);

const consoleMethods = ["log", "info", "warn", "error", "debug"] as const;
let watched: ReturnType<typeof spyOn>[] = [];
beforeEach(() => {
  watched = [
    ...consoleMethods.map((method) =>
      spyOn(console, method).mockImplementation(() => undefined)
    ),
    spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network")),
  ];
});
afterEach(() => {
  for (const spy of watched) {
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  }
});

const authorizing = () => {
  const calls: unknown[][] = [];
  const authorize = async (...args: unknown[]) => {
    calls.push(args);
    return true;
  };
  return { calls, authorize };
};

const writeWith = (
  request: VersionRequest,
  authorize: (...args: unknown[]) => Promise<unknown> = async () => true,
  record = recordFor()
) =>
  untyped(writePreviewDeploymentVersion, {
    versionAccessToken: adderToken,
    record,
    accessToken: syntheticToken,
    request,
    authorize,
  });

const readWith = (request: VersionRequest, record = recordFor()) =>
  readPreviewDeploymentVersion({
    record,
    accessToken: syntheticToken,
    request,
  });

const unusedWith = (request: VersionRequest, record = recordFor()) =>
  unusedPreviewDeploymentVersion({
    record,
    accessToken: syntheticToken,
    request,
  });

// A provider whose replies go through `edit` before they are sent.
const editedProvider = (
  edit: (
    call: { url: string; method: string },
    reply: Response
  ) => Response | Promise<Response>
) => {
  const provider = syntheticProvider();
  const recorder = recordingRequest(async (call) => {
    const reply = await provider.request(call.url, call.init);
    return edit(call, reply);
  });
  return { ...provider, calls: recorder.calls, request: recorder.request };
};

// Write

test("writes the canonical record once as version 1 of an empty secret", async () => {
  const provider = syntheticProvider();
  const { calls, authorize } = authorizing();
  const record = recordFor();
  const result = await writeWith(provider.request, authorize, record);

  expect(result).toEqual(expected);
  expect(Object.isFrozen(result)).toBe(true);
  expect(calls).toEqual([[]]);
  expect(provider.calls.map((call) => [call.method, call.url])).toEqual([
    ["GET", listUrlOf()],
    ["POST", addVersionUrlOf()],
    ["GET", listUrlOf()],
    ["GET", pointUrlOf()],
  ]);
  expect(provider.payloads).toEqual([addVersionBodyFor(record)]);
  for (const call of provider.calls) {
    expect(call.init.redirect).toBe("error");
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(call.init.headers).get("authorization")).toBe(
      `Bearer ${call.method === "POST" ? adderToken : syntheticToken}`
    );
  }
  expect(new Headers(provider.calls[1]?.init.headers).get("content-type")).toBe(
    "application/json"
  );
});

test("authorizes immediately before the POST, after proving the secret empty", async () => {
  const order: string[] = [];
  const provider = syntheticProvider();
  const { request } = recordingRequest((call) => {
    order.push(call.method);
    return provider.request(call.url, call.init);
  });
  await writeWith(request, async () => {
    order.push("authorize");
    return true;
  });
  expect(order).toEqual(["GET", "authorize", "POST", "GET", "GET"]);
});

test("only a literal true authorizes the write", async () => {
  for (const answer of [false, "true", 1, {}, undefined, null]) {
    const provider = syntheticProvider();
    expect(
      await writeWith(provider.request, async () => answer)
    ).toBeUndefined();
    expect(provider.calls.map((call) => call.method)).toEqual(["GET"]);
  }
  const provider = syntheticProvider();
  const throwing = async () => {
    throw new Error(syntheticToken);
  };
  expect(await writeWith(provider.request, throwing)).toBeUndefined();
  expect(provider.calls.map((call) => call.method)).toEqual(["GET"]);
});

test("the authorizer sees no token, payload or this", async () => {
  const provider = syntheticProvider();
  let seen: { self: unknown; args: unknown[] } | undefined;
  await writeWith(provider.request, async function (this: unknown, ...args) {
    seen = { self: this, args };
    return true;
  });
  expect(seen).toEqual({ self: undefined, args: [] });
});

test("refuses to write when any version already exists, in any state", async () => {
  for (const state of ["ENABLED", "DISABLED", "DESTROYED"]) {
    const provider = syntheticProvider({
      versions: [versionMetadata(name, { state })],
    });
    const { calls, authorize } = authorizing();
    expect(await writeWith(provider.request, authorize)).toBeUndefined();
    expect(calls).toEqual([]);
    expect(provider.calls.map((call) => call.method)).toEqual(["GET"]);
  }
});

test("refuses to write unless the first listing is a complete empty page", async () => {
  const doubtful: Response[] = [
    jsonResponse({ nextPageToken: "more" }),
    jsonResponse({ versions: [], nextPageToken: "more" }),
    jsonResponse({ versions: [], unexpected: true }),
    jsonResponse({ totalSize: 1 }),
    jsonResponse({ versions: [], totalSize: 1 }),
    jsonResponse({ versions: [], totalSize: -1 }),
    jsonResponse({ versions: [], totalSize: "0" }),
    jsonResponse({ versions: [], totalSize: null }),
    jsonResponse({ versions: [], totalSize: 0, nextPageToken: "more" }),
    jsonResponse({ versions: [versionMetadata(name)], totalSize: 0 }),
    jsonResponse([]),
    jsonResponse(null),
    jsonResponse({ error: { code: 404 } }, { status: 404 }),
    jsonResponse({}, { status: 201 }),
    new Response("{", { status: 200 }),
    new Response("\u{FEFF}{}", { status: 200 }),
  ];
  for (const reply of doubtful) {
    const { calls, request } = recordingRequest(() => reply);
    const { calls: asked, authorize } = authorizing();
    expect(await writeWith(request, authorize)).toBeUndefined();
    expect(asked).toEqual([]);
    expect(calls).toHaveLength(1);
  }
});

test("never repeats the POST, even when its reply is lost", async () => {
  const lost: ((call: { method: string }) => Response | Promise<Response>)[] = [
    () => Promise.reject(new TypeError("connection reset")),
    () => jsonResponse({ error: { code: 503 } }, { status: 503 }),
    () => new Response("not json"),
    () => jsonResponse({}),
  ];
  for (const reply of lost) {
    const provider = syntheticProvider();
    const { calls, request } = recordingRequest((call) =>
      call.method === "POST"
        ? reply(call)
        : provider.request(call.url, call.init)
    );
    expect(await writeWith(request)).toBeUndefined();
    expect(calls.map((call) => call.method)).toEqual(["GET", "POST"]);
  }
});

test("a POST reply must name exactly this deployment's version 1", async () => {
  const wrongNames = [
    versionNameOf(prNumber, siblingDeploymentId),
    versionNameOf(prNumber, priorDeploymentId),
    versionNameOf(prNumber + 1, deploymentId),
    name.replace(/versions\/1$/, "versions/2"),
    name.replace(/^projects\/\d+/, "projects/deskohub-workspace-sandbox"),
  ];
  for (const wrong of wrongNames) {
    const provider = editedProvider((call, reply) =>
      call.method === "POST" ? jsonResponse(versionMetadata(wrong)) : reply
    );
    expect(await writeWith(provider.request)).toBeUndefined();
    expect(provider.calls.map((call) => call.method)).toEqual(["GET", "POST"]);
  }
});

test("refuses version evidence outside the metadata contract", async () => {
  const doubtful: JsonObject[] = [
    { state: "DISABLED" },
    { clientSpecifiedPayloadChecksum: false },
    { clientSpecifiedPayloadChecksum: undefined },
    { createTime: "yesterday" },
    { etag: "" },
    { etag: "with space" },
    { payload: { data: "AA==" } },
    { destroyTime: createTime },
    { scheduledDestroyTime: createTime },
    {
      replicationStatus: {
        userManaged: { replicas: [{ location: "us-central1" }] },
      },
    },
    { replicationStatus: { automatic: {} } },
  ];
  for (const override of doubtful) {
    // Calls: 0 empty listing, 1 POST, 2 re-listing, 3 point read.
    for (const stage of [1, 2, 3]) {
      let index = -1;
      const provider = editedProvider((_call, reply) => {
        index += 1;
        if (index !== stage) return reply;
        const version = versionMetadata(name, override);
        return jsonResponse(stage === 2 ? { versions: [version] } : version);
      });
      expect(await writeWith(provider.request)).toBeUndefined();
    }
  }
});

test("the re-read must be one complete page holding only the new version", async () => {
  const listed = versionMetadata(name);
  const listings: JsonObject[] = [
    { versions: [listed], nextPageToken: "more" },
    { versions: [listed], totalSize: 2 },
    {
      versions: [
        versionMetadata(name.replace(/versions\/1$/, "versions/2")),
        listed,
      ],
    },
    {},
    { versions: [listed], unexpected: 1 },
  ];
  for (const listing of listings) {
    let posted = false;
    const provider = editedProvider((call, reply) => {
      if (call.method === "POST") posted = true;
      return posted && call.url === listUrlOf() ? jsonResponse(listing) : reply;
    });
    expect(await writeWith(provider.request)).toBeUndefined();
  }
});

test("the listing and point read must agree with the POST reply", async () => {
  for (const field of ["createTime", "etag"]) {
    for (const target of ["list", "point", "both"]) {
      let posted = false;
      const provider = editedProvider((call, reply) => {
        if (call.method === "POST") {
          posted = true;
          return reply;
        }
        if (!posted) return reply;
        const changed = field === "etag" ? '"other"' : "2026-12-17T12:00:01Z";
        if (target !== "point" && call.url === listUrlOf()) {
          return jsonResponse({
            versions: [versionMetadata(name, { [field]: changed })],
          });
        }
        if (target !== "list" && call.url === pointUrlOf()) {
          return jsonResponse(versionMetadata(name, { [field]: changed }));
        }
        return reply;
      });
      expect(await writeWith(provider.request)).toBeUndefined();
    }
  }
});

test("a version added during authorization defeats the write", async () => {
  const provider = syntheticProvider();
  const result = await writeWith(provider.request, async () => {
    provider.versions.push(versionMetadata(name));
    return true;
  });
  expect(result).toBeUndefined();
  expect(provider.calls.filter((call) => call.method === "POST")).toHaveLength(
    1
  );
});

test("caller changes after the call starts never reach the provider", async () => {
  const provider = syntheticProvider();
  const record = recordFor();
  const original = new Uint8Array(record);
  const input = {
    record,
    accessToken: syntheticToken,
    versionAccessToken: adderToken,
    request: provider.request,
    authorize: async () => {
      record.set(
        recordFor(prNumber, siblingDeploymentId).subarray(0, record.length)
      );
      input.accessToken = "ya29.other";
      input.versionAccessToken = "other-adder";
      input.request = async () => jsonResponse({});
      return true;
    },
  };
  const result = await writePreviewDeploymentVersion(input);
  expect(result).toEqual(expected);
  expect(provider.payloads).toEqual([addVersionBodyFor(original)]);
  for (const call of provider.calls) {
    expect(new Headers(call.init.headers).get("authorization")).toBe(
      `Bearer ${call.method === "POST" ? adderToken : syntheticToken}`
    );
  }
});

test("writes for one deployment never touch a sibling or prior head deployment", async () => {
  const sibling = syntheticProvider({ id: siblingDeploymentId });
  const prior = recordFor(
    prNumber,
    priorDeploymentId,
    "feat/preview",
    "c".repeat(40)
  );
  const priorProvider = syntheticProvider({ id: priorDeploymentId });
  expect(
    await writeWith(
      sibling.request,
      undefined,
      recordFor(prNumber, siblingDeploymentId)
    )
  ).toEqual(expected);
  expect(await writeWith(priorProvider.request, undefined, prior)).toEqual(
    expected
  );
  for (const call of sibling.calls)
    expect(call.url).toContain(
      versionNameOf(prNumber, siblingDeploymentId).slice(
        0,
        -"/versions/1".length
      )
    );
  for (const call of priorProvider.calls)
    expect(call.url).not.toContain(
      versionNameOf(prNumber, deploymentId).slice(0, -"/versions/1".length)
    );
  expect(versionNameOf(prNumber, siblingDeploymentId)).not.toBe(name);
  expect(versionNameOf(prNumber, priorDeploymentId)).not.toBe(name);
});

test("a sibling's existing version does not count as this deployment's", async () => {
  const sibling = versionNameOf(prNumber, siblingDeploymentId);
  const listed = recordingRequest((call) =>
    call.method === "GET" && call.url === listUrlOf()
      ? jsonResponse({ versions: [versionMetadata(sibling)] })
      : jsonResponse(versionMetadata(sibling))
  );
  expect(await readWith(listed.request)).toBeUndefined();
  expect(await unusedWith(listed.request)).toBe(false);
});

// Inputs

const validWrite = () => ({
  versionAccessToken: adderToken,
  record: recordFor(),
  accessToken: syntheticToken,
  request: syntheticProvider().request,
  authorize: async () => true,
});

test("refuses malformed input without any request or authorization", async () => {
  const canonical = recordFor();
  const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...canonical]);
  const spaced = new TextEncoder().encode(
    `${new TextDecoder().decode(canonical)} `
  );
  const malformed: object[] = [
    { record: withBom },
    { record: spaced },
    { record: new Uint8Array() },
    { record: Array.from(canonical) },
    { record: new TextDecoder().decode(canonical) },
    { record: recordFor(prNumber, deploymentId, "dependabot/npm/effect-4") },
    {
      record: recordFor(prNumber, deploymentId, "dependabot/github_actions/x"),
    },
    { accessToken: "" },
    { accessToken: "has space" },
    { accessToken: "x".repeat(4097) },
    { accessToken: new String(syntheticToken) },
    { request: undefined },
    { request: "fetch" },
    { versionAccessToken: undefined },
    { versionAccessToken: syntheticToken },
    { versionAccessToken: "bad token" },
    { authorize: undefined },
    { authorize: true },
    { extra: "key" },
    { path: "/versions/2" },
    { version: "2" },
  ];
  for (const change of malformed) {
    const calls: string[] = [];
    const input = {
      ...validWrite(),
      request: async () => {
        calls.push("request");
        return jsonResponse({});
      },
      authorize: async () => {
        calls.push("authorize");
        return true;
      },
      ...change,
    };
    expect(await untyped(writePreviewDeploymentVersion, input)).toBeUndefined();
    if (
      !Object.hasOwn(change, "authorize") &&
      !Object.hasOwn(change, "versionAccessToken")
    ) {
      const { authorize: _, versionAccessToken: __, ...readInput } = input;
      expect(
        await untyped(readPreviewDeploymentVersion, readInput)
      ).toBeUndefined();
      expect(await untyped(unusedPreviewDeploymentVersion, readInput)).toBe(
        false
      );
    }
    expect(calls).toEqual([]);
  }
});

test("refuses input that is not plain own data", async () => {
  const valid = validWrite();
  const getter = { ...valid };
  Object.defineProperty(getter, "record", {
    get: () => recordFor(),
    enumerable: true,
  });
  const inherited = Object.create(valid);
  const hidden = { ...valid };
  Object.defineProperty(hidden, "secret", { value: 1, enumerable: false });
  const symbol = { ...valid, [Symbol("x")]: 1 };
  class Input {
    record = valid.record;
    accessToken = valid.accessToken;
    request = valid.request;
    authorize = valid.authorize;
  }
  const throwing = new Proxy(valid, {
    getPrototypeOf() {
      throw new Error(syntheticToken);
    },
  });
  for (const input of [
    getter,
    inherited,
    hidden,
    symbol,
    new Input(),
    throwing,
    undefined,
    null,
    "input",
    [valid],
  ]) {
    expect(await untyped(writePreviewDeploymentVersion, input)).toBeUndefined();
    expect(await untyped(readPreviewDeploymentVersion, input)).toBeUndefined();
    expect(await untyped(unusedPreviewDeploymentVersion, input)).toBe(false);
  }
  expect(
    await untyped(writePreviewDeploymentVersion, undefined)
  ).toBeUndefined();
});

test("never falls back to the global fetch", async () => {
  const {
    authorize: _,
    request: __,
    versionAccessToken: ___,
    ...withoutRequest
  } = validWrite();
  expect(
    await untyped(writePreviewDeploymentVersion, {
      ...withoutRequest,
      authorize: _,
    })
  ).toBeUndefined();
  expect(
    await untyped(readPreviewDeploymentVersion, withoutRequest)
  ).toBeUndefined();
  expect(await untyped(unusedPreviewDeploymentVersion, withoutRequest)).toBe(
    false
  );
});

// Read

test("reads the written version through one listing and one point read", async () => {
  const provider = syntheticProvider({ versions: [versionMetadata(name)] });
  const result = await readWith(provider.request);
  expect(result).toEqual(expected);
  expect(Object.isFrozen(result)).toBe(true);
  expect(provider.calls.map((call) => [call.method, call.url])).toEqual([
    ["GET", listUrlOf()],
    ["GET", pointUrlOf()],
  ]);
  for (const call of provider.calls) {
    expect(call.init.body).toBeUndefined();
    expect(call.url).not.toContain(":access");
    expect(call.url).not.toContain("IamPolicy");
  }
});

test("read refuses missing, extra or disagreeing versions", async () => {
  const second = name.replace(/versions\/1$/, "versions/2");
  const cases: VersionRequest[] = [
    syntheticProvider().request,
    syntheticProvider({
      versions: [versionMetadata(name), versionMetadata(second)],
    }).request,
    syntheticProvider({
      versions: [versionMetadata(name, { state: "DISABLED" })],
    }).request,
    recordingRequest((call) =>
      call.url === listUrlOf()
        ? jsonResponse({ versions: [versionMetadata(name)] })
        : jsonResponse(versionMetadata(name, { etag: '"changed"' }))
    ).request,
    recordingRequest((call) =>
      call.url === listUrlOf()
        ? jsonResponse({ versions: [versionMetadata(name)] })
        : jsonResponse({ error: { code: 404 } }, { status: 404 })
    ).request,
    recordingRequest((call) =>
      call.url === listUrlOf()
        ? jsonResponse({
            versions: [versionMetadata(name)],
            nextPageToken: "x",
          })
        : jsonResponse(versionMetadata(name))
    ).request,
  ];
  for (const request of cases) expect(await readWith(request)).toBeUndefined();
});

test("read and write refuse redirected, foreign or non-intrinsic replies", async () => {
  const listing = { versions: [versionMetadata(name)] };
  const redirected = jsonResponse(listing);
  Object.defineProperty(redirected, "redirected", { value: true });
  class Subclassed extends Response {}
  const sub = new Subclassed(JSON.stringify(listing), { status: 200 });
  const foreign = jsonResponse(listing);
  Object.defineProperty(foreign, "url", { value: "https://example.test/" });
  for (const reply of [redirected, sub, foreign]) {
    const { request } = recordingRequest(() => reply);
    expect(await readWith(request)).toBeUndefined();
  }
  // Replies that would otherwise pass, but not as genuine Responses.
  class Wrapped extends Response {}
  const subclassed = editedProvider(
    async (_call, reply) =>
      new Wrapped(await reply.text(), { status: reply.status })
  );
  subclassed.versions.push(versionMetadata(name));
  expect(await readWith(subclassed.request)).toBeUndefined();
  const shadowed = editedProvider((_call, reply) => {
    Object.defineProperty(reply, "status", { value: reply.status });
    return reply;
  });
  shadowed.versions.push(versionMetadata(name));
  expect(await readWith(shadowed.request)).toBeUndefined();
  // A look-alike object, as an untyped transport may return.
  const plain = { status: 200, json: async () => listing };
  const plainRequest: VersionRequest = (...args) =>
    Reflect.apply(async () => plain, undefined, args);
  expect(await readWith(plainRequest)).toBeUndefined();
});

test("bounds every reply to 64 KiB", async () => {
  const oversized = recordingRequest(() =>
    jsonResponse({ versions: [versionMetadata(name)], pad: "x".repeat(70_000) })
  );
  expect(await readWith(oversized.request)).toBeUndefined();
  const declared = recordingRequest(
    () =>
      new Response("{}", {
        status: 200,
        headers: { "content-length": String(64 * 1024 + 1) },
      })
  );
  expect(await unusedWith(declared.request)).toBe(false);
  expect(await writeWith(declared.request)).toBeUndefined();
});

// Unused

test("unused is true only for a positively empty complete listing", async () => {
  for (const body of [{}, { versions: [] }]) {
    const { calls, request } = recordingRequest(() => jsonResponse(body));
    expect(await unusedWith(request)).toBe(true);
    expect(calls.map((call) => [call.method, call.url])).toEqual([
      ["GET", listUrlOf()],
    ]);
  }
  const doubtful: (() => Response | Promise<Response>)[] = [
    () => jsonResponse({ versions: [versionMetadata(name)] }),
    () =>
      jsonResponse({
        versions: [versionMetadata(name, { state: "DESTROYED" })],
      }),
    () => jsonResponse({ nextPageToken: "more" }),
    () => jsonResponse({ totalSize: 1 }),
    () => jsonResponse({ error: { code: 404 } }, { status: 404 }),
    () => jsonResponse({ error: { code: 403 } }, { status: 403 }),
    () => Promise.reject(new TypeError("lost")),
    () => new Response("{"),
  ];
  for (const reply of doubtful) {
    expect(await unusedWith(recordingRequest(reply).request)).toBe(false);
  }
});

// Bounds

const withTimeout = async (run: (abort: () => void) => Promise<void>) => {
  const controllers: AbortController[] = [];
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const controller = new AbortController();
    controllers.push(controller);
    return controller.signal;
  });
  try {
    await run(() => {
      for (const controller of controllers) {
        controller.abort(new DOMException("timed out", "TimeoutError"));
      }
    });
    expect(timeout.mock.calls.every(([ms]) => ms === 15_000)).toBe(true);
  } finally {
    timeout.mockRestore();
  }
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("gives up at the bound even when the transport ignores cancellation", async () => {
  await withTimeout(async (abort) => {
    const hanging: VersionRequest = () =>
      new Promise<Response>(() => undefined);
    const read = readWith(hanging);
    const unused = unusedWith(hanging);
    await settle();
    abort();
    expect(await read).toBeUndefined();
    expect(await unused).toBe(false);
  });
});

test("a timed-out POST is never repeated or re-read", async () => {
  await withTimeout(async (abort) => {
    const provider = syntheticProvider();
    const { calls, request } = recordingRequest((call) =>
      call.method === "POST"
        ? new Promise<Response>(() => undefined)
        : provider.request(call.url, call.init)
    );
    const pending = writeWith(request);
    while (!calls.some((call) => call.method === "POST")) await settle();
    abort();
    expect(await pending).toBeUndefined();
    expect(calls.map((call) => call.method)).toEqual(["GET", "POST"]);
  });
});

test("gives up when a reply body stalls past the bound", async () => {
  await withTimeout(async (abort) => {
    const { request } = recordingRequest(
      () =>
        new Response(
          new ReadableStream({ pull: () => new Promise(() => undefined) })
        )
    );
    const pending = readWith(request);
    await settle();
    abort();
    expect(await pending).toBeUndefined();
  });
});

// Redaction

test("never throws or exposes the token or record in any outcome", async () => {
  const leaking: VersionRequest = async () => {
    throw new Error(
      `${syntheticToken} ${new TextDecoder().decode(recordFor())}`
    );
  };
  const results = [
    await writeWith(leaking),
    await readWith(leaking),
    await unusedWith(leaking),
    await writeWith(syntheticProvider().request),
    await readWith(
      syntheticProvider({ versions: [versionMetadata(name)] }).request
    ),
  ];
  const text = JSON.stringify(results);
  expect(text).not.toContain(syntheticToken);
  expect(text).not.toContain("payload");
  expect(text).not.toContain("feat/preview");
  for (const result of results) {
    if (result instanceof Object) {
      expect(Object.keys(result).sort()).toEqual([
        "createTime",
        "etag",
        "version",
      ]);
    }
  }
});

test("erases the request body after the write", async () => {
  const provider = syntheticProvider();
  let sent: Uint8Array | undefined;
  const { request } = recordingRequest((call) => {
    if (call.method === "POST" && call.init.body instanceof Uint8Array) {
      sent = call.init.body;
    }
    return provider.request(call.url, call.init);
  });
  expect(await writeWith(request)).toEqual(expected);
  expect(sent?.byteLength).toBeGreaterThan(0);
  expect(sent?.every((byte) => byte === 0)).toBe(true);
});

test("leaves the caller's record untouched", async () => {
  const record = recordFor();
  const copy = new Uint8Array(record);
  await writeWith(syntheticProvider().request, undefined, record);
  expect(record).toEqual(copy);
});

test("the transport never receives the private target or binding as its receiver", async () => {
  const provider = syntheticProvider();
  const detached: boolean[] = [];
  const request: VersionRequest = async function (this: unknown, url, init) {
    detached.push(this === undefined);
    return provider.request(url, init);
  };
  expect(await writeWith(request)).toBeDefined();
  expect(detached).toEqual([true, true, true, true]);
});
