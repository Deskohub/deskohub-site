import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as Redacted from "effect/Redacted";
import { crc32c } from "./crc32c.mjs";
import {
  type PreviewDeploymentRecordRequest,
  previewDeploymentRecordName,
  readPreviewDeploymentRecord,
} from "./preview-deployment-record";
import {
  accessReply,
  base64Of,
  deploymentId,
  inputKeys,
  jsonResponse,
  prNumber,
  recordFor,
  recordingRequest,
  syntheticToken,
  type UntypedInput,
  validInput,
} from "./preview-deployment-record.test-utils";
import { previewEnvironmentId } from "./preview-environment.mjs";
import { sha256Hex } from "./sha256.mjs";

const repositoryId = 1015951989;
const projectNumber = "759037106024";
const secretOf = (pr: number, id: string) =>
  `${previewEnvironmentId({ repositoryId, prNumber: pr })}-runtime-${sha256Hex(id)}`;
const nameOf = (pr: number, id: string) =>
  `projects/${projectNumber}/secrets/${secretOf(pr, id)}/versions/1`;
const name = nameOf(prNumber, deploymentId);
const accessUrl = `https://secretmanager.googleapis.com/v1/${name}:access`;

/** Calls with arguments the signatures reject, as an untyped caller can. */
const untypedName = (...args: unknown[]): unknown =>
  Reflect.apply(previewDeploymentRecordName, undefined, args);
const untypedRead = (...args: unknown[]): Promise<Uint8Array | undefined> =>
  Reflect.apply(readPreviewDeploymentRecord, undefined, args);

const replyWith =
  <Value>(value: Value, init?: ResponseInit) =>
  () =>
    jsonResponse(value, init);
const validReply = () => replyWith(accessReply(name, recordFor()));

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

test("names version 1 of the deployment's runtime secret by project number", () => {
  expect(previewDeploymentRecordName(prNumber, deploymentId)).toBe(name);
  expect(name).toMatch(
    /^projects\/759037106024\/secrets\/wp-[0-9a-f]{6}-1878-runtime-[0-9a-f]{64}\/versions\/1$/
  );
});

test("gives sibling PRs and other deployments different names", () => {
  const names = new Set([
    previewDeploymentRecordName(prNumber, deploymentId),
    previewDeploymentRecordName(prNumber + 1, deploymentId),
    previewDeploymentRecordName(prNumber, "dpl_other"),
  ]);
  expect(names.size).toBe(3);
  expect(previewDeploymentRecordName(1, deploymentId)).toBe(
    nameOf(1, deploymentId)
  );
  expect(previewDeploymentRecordName(999999999, deploymentId)).toBe(
    nameOf(999999999, deploymentId)
  );
});

test("names nothing for an invalid PR number or deployment ID", () => {
  for (const pr of [
    0,
    -1,
    1.5,
    1000000000,
    Number.MAX_SAFE_INTEGER + 2,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "1878",
    1878n,
    new Number(1878),
    { valueOf: () => 1878 },
    [1878],
    null,
    undefined,
  ]) {
    expect(untypedName(pr, deploymentId)).toBeUndefined();
  }
  for (const id of [
    "",
    "dpl_",
    "dpl_has-dash",
    `dpl_${"a".repeat(65)}`,
    " dpl_synthetic",
    "DPL_synthetic",
    new String(deploymentId),
    { toString: () => deploymentId },
    null,
    undefined,
  ]) {
    expect(untypedName(prNumber, id)).toBeUndefined();
  }
  expect(untypedName(prNumber)).toBeUndefined();
});

test("reads the exact record with one bounded bearer GET", async () => {
  const record = recordFor();
  const { calls, request } = recordingRequest(validReply());
  const timeout = spyOn(AbortSignal, "timeout");
  try {
    const bytes = await readPreviewDeploymentRecord(validInput(request));
    expect(bytes).toEqual(record);
    expect(timeout).toHaveBeenCalledTimes(1);
    expect(timeout).toHaveBeenCalledWith(15_000);
  } finally {
    timeout.mockRestore();
  }
  expect(calls).toHaveLength(1);
  const [call] = calls;
  expect(call?.url).toBe(accessUrl);
  expect(call?.init.method).toBe("GET");
  expect(call?.init.redirect).toBe("error");
  expect(call?.init.cache).toBe("no-store");
  expect(call?.init.body).toBeUndefined();
  expect(call?.init.signal).toBeInstanceOf(AbortSignal);
  expect(new Headers(call?.init.headers).get("authorization")).toBe(
    `Bearer ${syntheticToken}`
  );
});

test("returns fresh bytes the provider reply cannot alias", async () => {
  const { request } = recordingRequest(validReply());
  const first = await readPreviewDeploymentRecord(validInput(request));
  const second = await readPreviewDeploymentRecord(validInput(request));
  expect(first).toBeInstanceOf(Uint8Array);
  expect(first?.buffer).not.toBe(second?.buffer);
  expect(first?.byteOffset).toBe(0);
  expect(first?.buffer.byteLength).toBe(first?.byteLength);
  first?.fill(0);
  expect(second).toEqual(recordFor());
});

test("refuses a record of a sibling PR or another deployment", async () => {
  for (const record of [
    recordFor(prNumber + 1, deploymentId),
    recordFor(prNumber, "dpl_other"),
  ]) {
    const { request } = recordingRequest(replyWith(accessReply(name, record)));
    expect(
      await readPreviewDeploymentRecord(validInput(request))
    ).toBeUndefined();
  }
});

test("refuses a reply naming another secret, project or version", async () => {
  const secret = secretOf(prNumber, deploymentId);
  for (const replyName of [
    nameOf(prNumber + 1, deploymentId),
    nameOf(prNumber, "dpl_other"),
    `projects/deskohub-workspace-sandbox/secrets/${secret}/versions/1`,
    `projects/123456789012/secrets/${secret}/versions/1`,
    `projects/${projectNumber}/secrets/${secret}/versions/2`,
    `projects/${projectNumber}/secrets/${secret}/versions/latest`,
    `projects/${projectNumber}/secrets/${secret}/versions/01`,
    `projects/${projectNumber}/secrets/${secret}`,
    `${name}/`,
    ` ${name}`,
    name.toUpperCase(),
    "",
  ]) {
    const { request } = recordingRequest(
      replyWith(accessReply(replyName, recordFor()))
    );
    expect(
      await readPreviewDeploymentRecord(validInput(request))
    ).toBeUndefined();
  }
});

test("refuses malformed and inexact reply bodies", async () => {
  const record = recordFor();
  const data = base64Of(record);
  const dataCrc32c = String(crc32c(record));
  const bodies: unknown[] = [
    null,
    [],
    "text",
    {},
    { name },
    { payload: { data, dataCrc32c } },
    { name, payload: null },
    { name, payload: [] },
    { name, payload: { data } },
    { name, payload: { dataCrc32c } },
    { name, payload: { data, dataCrc32c }, extra: true },
    { name, payload: { data, dataCrc32c, extra: true } },
    { name, payload: { data, dataCrc32c, dataCrc32cValid: true } },
    { name: 1, payload: { data, dataCrc32c } },
    { name, payload: { data: Array.from(record), dataCrc32c } },
  ];
  for (const body of bodies) {
    const { request } = recordingRequest(replyWith(body));
    expect(
      await readPreviewDeploymentRecord(validInput(request))
    ).toBeUndefined();
  }
  const reply = JSON.stringify(accessReply(name, record));
  for (const text of [
    "",
    "{",
    `\ufeff${reply}`,
    `${reply}{}`,
    `{"__proto__":{"x":1},${reply.slice(1)}`,
    reply.replace(/\}$/u, `,"name":"other"}`),
  ]) {
    const { request } = recordingRequest(() => new Response(text));
    expect(
      await readPreviewDeploymentRecord(validInput(request))
    ).toBeUndefined();
  }
});

test("refuses non-canonical, empty, oversized or unsafe data", async () => {
  const record = recordFor();
  const canonical = base64Of(record);
  const reply = (data: string, dataCrc32c = String(crc32c(record))) => ({
    name,
    payload: { data, dataCrc32c },
  });
  // Change only the padding bits, so the data still decodes to `record`.
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const withUnusedBitsSet = (data: string) => {
    const end = data.replace(/=+$/u, "");
    const last = alphabet[alphabet.indexOf(end.at(-1) ?? "") ^ 1] ?? "";
    return `${end.slice(0, -1)}${last}${data.slice(end.length)}`;
  };
  expect(atob(withUnusedBitsSet(canonical))).toBe(atob(canonical));
  const big = new Uint8Array(4097).fill(0x20);
  const valid = (bytes: Uint8Array) =>
    reply(base64Of(bytes), String(crc32c(bytes)));
  const cases = [
    reply(canonical.replace(/=+$/, "")),
    reply(` ${canonical}`),
    reply(`${canonical}\n`),
    reply(withUnusedBitsSet(canonical)),
    reply(`${canonical.slice(0, 4)}\n${canonical.slice(4)}`),
    reply("QR=="),
    reply("====", "0"),
    valid(new Uint8Array()),
    valid(big),
    valid(new TextEncoder().encode("not a binding")),
    valid(new Uint8Array([0xff, 0xfe, ...record])),
    valid(new Uint8Array([0xef, 0xbb, 0xbf, ...record])),
    valid(new TextEncoder().encode(` ${new TextDecoder().decode(record)}`)),
  ];
  expect(canonical).toMatch(/=$/u);
  for (const body of cases) {
    const { request } = recordingRequest(replyWith(body));
    expect(
      await readPreviewDeploymentRecord(validInput(request))
    ).toBeUndefined();
  }
});

test("refuses a missing, non-canonical or mismatched checksum", async () => {
  const record = recordFor();
  const checksum = crc32c(record);
  const data = base64Of(record);
  for (const dataCrc32c of [
    checksum,
    String(checksum ^ 1),
    `0${checksum}`,
    `+${checksum}`,
    ` ${checksum}`,
    `${checksum}.0`,
    String(checksum - 2 ** 32),
    String(checksum + 2 ** 32),
    checksum.toString(16),
    "",
    null,
  ]) {
    const { request } = recordingRequest(
      replyWith({ name, payload: { data, dataCrc32c } })
    );
    expect(
      await readPreviewDeploymentRecord(validInput(request))
    ).toBeUndefined();
  }
});

test("refuses lost, failed or wrongly framed responses", async () => {
  const record = recordFor();
  const text = JSON.stringify(accessReply(name, record));
  const replies = [
    () => Promise.reject(new TypeError("network lost")),
    () => {
      throw new Error("synchronous failure");
    },
    () => Response.error(),
    () => jsonResponse(accessReply(name, record), { status: 201 }),
    () => jsonResponse(accessReply(name, record), { status: 404 }),
    () => jsonResponse(accessReply(name, record), { status: 500 }),
    () => new Response(null),
    () => new Response(text.slice(0, -10)),
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(text.slice(0, 20)));
            controller.error(new Error("stream lost"));
          },
        })
      ),
    () => new Response(text, { headers: { "content-length": "16385" } }),
    () => new Response(`${text}${" ".repeat(16 * 1024)}`),
  ];
  for (const reply of replies) {
    const { calls, request } = recordingRequest(reply);
    expect(
      await readPreviewDeploymentRecord(validInput(request))
    ).toBeUndefined();
    expect(calls).toHaveLength(1);
  }
  const { request } = recordingRequest(validReply());
  for (const reply of [accessReply(name, record), { status: 200 }, undefined]) {
    let calls = 0;
    const answer = async () => {
      calls += 1;
      return reply;
    };
    expect(
      await untypedRead({ ...validInput(request), request: answer })
    ).toBeUndefined();
    expect(calls).toBe(1);
  }
});

test("accepts a body that fills the response bound exactly", async () => {
  const text = JSON.stringify(accessReply(name, recordFor()));
  const padded = `${text}${" ".repeat(16 * 1024 - text.length)}`;
  const { request } = recordingRequest(() => new Response(padded));
  expect(await readPreviewDeploymentRecord(validInput(request))).toEqual(
    recordFor()
  );
});

test("refuses a redirected reply or one from another URL", async () => {
  const redirected = () => {
    const response = jsonResponse(accessReply(name, recordFor()));
    Object.setPrototypeOf(
      response,
      Object.create(Response.prototype, {
        redirected: { get: () => true },
      })
    );
    return response;
  };
  const fromUrl = (url: string) => () => {
    const response = jsonResponse(accessReply(name, recordFor()));
    Object.defineProperty(response, "url", { value: url });
    return response;
  };
  for (const reply of [
    redirected,
    fromUrl("https://secretmanager.googleapis.com/v1/other:access"),
    fromUrl(`${accessUrl}?alt=json`),
    fromUrl(accessUrl.replace("https:", "http:")),
  ]) {
    const { request } = recordingRequest(reply);
    expect(
      await readPreviewDeploymentRecord(validInput(request))
    ).toBeUndefined();
  }
});

test("refuses response objects whose fields are not the intrinsic ones", async () => {
  class Forged extends Response {
    override get status() {
      return 200;
    }
  }
  const record = recordFor();
  const text = JSON.stringify(accessReply(name, record));
  const shadowed = () => {
    const response = new Response(text, { status: 500 });
    Object.defineProperty(response, "status", { value: 200 });
    return response;
  };
  for (const reply of [
    () => new Forged(text, { status: 500 }),
    shadowed,
    () => {
      const response = new Response(text);
      Object.defineProperty(response, "body", { get: () => null });
      return response;
    },
  ]) {
    const { request } = recordingRequest(reply);
    expect(
      await readPreviewDeploymentRecord(validInput(request))
    ).toBeUndefined();
  }
});

test("reads only exact own plain input fields", async () => {
  const { calls, request } = recordingRequest(validReply());
  const base = validInput(request);
  const copy = (): UntypedInput => ({ ...base });
  const getter = (key: (typeof inputKeys)[number]) => {
    const input = copy();
    const value = input[key];
    delete input[key];
    Object.defineProperty(input, key, { enumerable: true, get: () => value });
    return input;
  };
  const hidden = (key: (typeof inputKeys)[number]) => {
    const input = copy();
    Object.defineProperty(input, key, { enumerable: false, value: input[key] });
    return input;
  };
  const inherited = (key: (typeof inputKeys)[number]) => {
    const input = Object.create({ [key]: copy()[key] });
    for (const other of inputKeys) {
      if (other !== key) input[other] = copy()[other];
    }
    return input;
  };
  class Input {
    prNumber = base.prNumber;
    deploymentId = base.deploymentId;
    accessToken = base.accessToken;
    request = base.request;
  }
  const inputs = [
    undefined,
    null,
    "input",
    [base],
    new Input(),
    { ...base, extra: true },
    { ...base, [Symbol("extra")]: true },
    ...inputKeys.flatMap((key) => [getter(key), hidden(key), inherited(key)]),
  ];
  for (const input of inputs) {
    expect(await untypedRead(input)).toBeUndefined();
  }
  expect(calls).toHaveLength(0);
  expect(await untypedRead(Object.assign(Object.create(null), base))).toEqual(
    recordFor()
  );
  expect(calls).toHaveLength(1);
});

test("refuses invalid PR numbers, deployment IDs and transports without a request", async () => {
  const { calls, request } = recordingRequest(validReply());
  const overrides: UntypedInput[] = [
    { prNumber: "1878" },
    { prNumber: new Number(1878) },
    { prNumber: 1878.5 },
    { prNumber: 0 },
    { prNumber: 1000000000 },
    { prNumber: { valueOf: () => 1878 } },
    { deploymentId: new String(deploymentId) },
    { deploymentId: "dpl_other!" },
    { deploymentId: undefined },
    { request: undefined },
    { request: "fetch" },
    { request: { call: request } },
  ];
  for (const override of overrides) {
    expect(
      await untypedRead({ ...validInput(request), ...override })
    ).toBeUndefined();
  }
  expect(calls).toHaveLength(0);
});

test("accepts only a redacted token that is a valid bearer token", async () => {
  const { calls, request } = recordingRequest(validReply());
  const forged = Object.create(
    Object.getPrototypeOf(Redacted.make(syntheticToken))
  );
  for (const accessToken of [
    syntheticToken,
    new String(syntheticToken),
    { value: syntheticToken },
    forged,
    Redacted.make(""),
    Redacted.make(`${syntheticToken} extra`),
    Redacted.make(`${syntheticToken}\r\nx-injected: 1`),
    Redacted.make("a".repeat(4097)),
    Redacted.make(new String(syntheticToken)),
    Redacted.make(42),
    Redacted.make(undefined),
  ]) {
    expect(
      await untypedRead({ ...validInput(request), accessToken })
    ).toBeUndefined();
  }
  expect(calls).toHaveLength(0);
});

test("never exposes the token in the request URL or outcome", async () => {
  const { calls, request } = recordingRequest(() => {
    throw new Error(`echo ${syntheticToken}`);
  });
  const outcome = await readPreviewDeploymentRecord(validInput(request));
  expect(outcome).toBeUndefined();
  expect(calls[0]?.url).not.toContain(syntheticToken);
});

test("snapshots the input before its first await and never mutates it", async () => {
  let release: (response: Response) => void = () => undefined;
  const { calls, request } = recordingRequest(
    () =>
      new Promise<Response>((resolve) => {
        release = resolve;
      })
  );
  const other = recordingRequest(validReply());
  const input = validInput(request);
  const pending = readPreviewDeploymentRecord(input);
  Object.assign(input, {
    prNumber: prNumber + 1,
    deploymentId: "dpl_other",
    accessToken: Redacted.make("other-token"),
    request: other.request,
  });
  expect(calls).toHaveLength(1);
  release(jsonResponse(accessReply(name, recordFor())));
  expect(await pending).toEqual(recordFor());
  expect(other.calls).toHaveLength(0);
  expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe(
    `Bearer ${syntheticToken}`
  );

  const untouched = validInput(request);
  const copy = { ...untouched };
  const second = recordingRequest(validReply());
  await readPreviewDeploymentRecord({ ...untouched, request: second.request });
  expect(untouched).toEqual(copy);
  expect(Object.isFrozen(untouched)).toBe(false);
});

test("gives up once the 15 second bound expires, even if the transport hangs", async () => {
  const controller = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(
    controller.signal
  );
  try {
    const hanging: PreviewDeploymentRecordRequest = () =>
      new Promise<Response>(() => undefined);
    const pending = readPreviewDeploymentRecord(validInput(hanging));
    controller.abort(new DOMException("timed out", "TimeoutError"));
    expect(await pending).toBeUndefined();
  } finally {
    timeout.mockRestore();
  }
});

test("gives up when the body stalls past the bound", async () => {
  const controller = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(
    controller.signal
  );
  try {
    const { request } = recordingRequest(
      () =>
        new Response(
          new ReadableStream({ pull: () => new Promise(() => undefined) })
        )
    );
    const pending = readPreviewDeploymentRecord(validInput(request));
    await Promise.resolve();
    controller.abort(new DOMException("timed out", "TimeoutError"));
    expect(await pending).toBeUndefined();
  } finally {
    timeout.mockRestore();
  }
});

test("never throws for any input", async () => {
  const hostile = new Proxy(
    {},
    {
      getPrototypeOf: () => {
        throw new Error("trap");
      },
      ownKeys: () => {
        throw new Error("trap");
      },
    }
  );
  expect(await untypedRead(hostile)).toBeUndefined();
  expect(untypedName(prNumber, hostile)).toBeUndefined();
});

test("the record reader never exposes its mutable verification target to the transport", async () => {
  const { request } = recordingRequest(validReply());
  let detached = false;
  const bytes = await readPreviewDeploymentRecord(
    validInput(function (this: unknown, url, init) {
      detached = this === undefined;
      return request(url, init);
    })
  );
  expect(bytes).toEqual(recordFor());
  expect(detached).toBe(true);
});
