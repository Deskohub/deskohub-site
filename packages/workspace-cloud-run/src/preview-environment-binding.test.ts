import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  decodePreviewEnvironmentBinding,
  encodePreviewEnvironmentBinding,
  type PreviewEnvironmentBinding,
} from "./preview-environment-binding";

const expected = {
  prNumber: 1878,
  headRef: "feat/preview",
  commitSha: "a".repeat(40),
  deploymentId: "dpl_mock",
  neonBranchId: "br-synthetic",
  databaseEndpoint: "b".repeat(64),
};
const deployment = {
  id: "dpl_mock",
  origin: "https://deskohub-mock.vercel.app",
};
const binding = { expected, deployment };

const canonical = `{"schema":"workspace-preview-environment-binding/v1","expected":{"prNumber":1878,"headRef":"feat/preview","commitSha":"${"a".repeat(40)}","deploymentId":"dpl_mock","neonBranchId":"br-synthetic","databaseEndpoint":"${"b".repeat(64)}"},"deployment":{"id":"dpl_mock","origin":"https://deskohub-mock.vercel.app"}}`;

const bytesOf = (text: string) => new TextEncoder().encode(text);
const textOf = (bytes: Uint8Array | undefined) =>
  bytes && new TextDecoder().decode(bytes);
const encodeValid = (input: PreviewEnvironmentBinding) => {
  const bytes = encodePreviewEnvironmentBinding(input);
  if (!bytes) throw new Error("the synthetic binding must encode");
  return bytes;
};
const encoded = () => encodeValid(binding);

/** Calls with arguments the signature would reject, as an untyped caller can. */
const untypedEncode = (...args: unknown[]): unknown =>
  Reflect.apply(encodePreviewEnvironmentBinding, undefined, args);
const untypedDecode = (...args: unknown[]): unknown =>
  Reflect.apply(decodePreviewEnvironmentBinding, undefined, args);

const consoleMethods = ["log", "info", "warn", "error", "debug"] as const;
let consoleSpies: ReturnType<typeof spyOn>[] = [];
beforeEach(() => {
  consoleSpies = consoleMethods.map((method) =>
    spyOn(console, method).mockImplementation(() => undefined)
  );
});
afterEach(() => {
  for (const spy of consoleSpies) {
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  }
});

test("encodes the canonical record and decodes it to the same binding", () => {
  const bytes = encodePreviewEnvironmentBinding(binding);
  expect(bytes).toBeInstanceOf(Uint8Array);
  expect(textOf(bytes)).toBe(canonical);
  const decoded = decodePreviewEnvironmentBinding(bytesOf(canonical));
  expect(decoded).toEqual(binding);
  expect(Object.keys(decoded ?? {})).toEqual(["expected", "deployment"]);
  expect(Object.keys(decoded?.expected ?? {})).toEqual(Object.keys(expected));
  expect(Object.keys(decoded?.deployment ?? {})).toEqual(["id", "origin"]);
  expect(untypedEncode(decoded)).toEqual(bytes);
});

test("encodes plain data in any key order to the same bytes", () => {
  const reordered = {
    deployment: { origin: deployment.origin, id: deployment.id },
    expected: Object.fromEntries(Object.entries(expected).reverse()),
  };
  expect(untypedEncode(reordered)).toEqual(encoded());
  const nullPrototype = Object.assign(Object.create(null), {
    expected: Object.assign(Object.create(null), expected),
    deployment: Object.assign(Object.create(null), deployment),
  });
  expect(encodePreviewEnvironmentBinding(nullPrototype)).toEqual(encoded());
});

test("keeps sibling PRs on the same commit apart", () => {
  const sibling = {
    expected: {
      ...expected,
      prNumber: 1879,
      headRef: "feat/sibling",
      deploymentId: "dpl_sibling",
      neonBranchId: "br-sibling",
      databaseEndpoint: "c".repeat(64),
    },
    deployment: {
      id: "dpl_sibling",
      origin: "https://deskohub-sibling.vercel.app",
    },
  };
  const siblingBytes = encodeValid(sibling);
  expect(siblingBytes).not.toEqual(encoded());
  expect(decodePreviewEnvironmentBinding(siblingBytes)).toEqual(sibling);
  expect(decodePreviewEnvironmentBinding(encoded())).toEqual(binding);
});

test("binds every target field and the deployment origin", () => {
  const seen = new Set([textOf(encoded())]);
  for (const change of [
    { expected: { ...expected, prNumber: 1879 } },
    { expected: { ...expected, headRef: "feat/other" } },
    { expected: { ...expected, commitSha: `${"a".repeat(39)}b` } },
    {
      expected: { ...expected, deploymentId: "dpl_other" },
      deployment: { ...deployment, id: "dpl_other" },
    },
    { expected: { ...expected, neonBranchId: "br-replacement" } },
    { expected: { ...expected, databaseEndpoint: "c".repeat(64) } },
    { deployment: { ...deployment, origin: "https://other-mock.vercel.app" } },
  ]) {
    const changed = { ...binding, ...change };
    const bytes = encodeValid(changed);
    expect(seen.has(textOf(bytes))).toBe(false);
    seen.add(textOf(bytes));
    const decoded = decodePreviewEnvironmentBinding(bytes);
    expect(decoded).toEqual(changed);
    expect(decoded).not.toEqual(binding);
  }
});

test("rejects an invalid target, a foreign deployment or an origin alias", () => {
  for (const change of [
    { expected: { ...expected, databaseEndpoint: "b".repeat(63) } },
    { expected: { ...expected, databaseEndpoint: "B".repeat(64) } },
    { expected: { ...expected, neonBranchId: "branch-synthetic" } },
    { expected: { ...expected, neonBranchId: "br-" } },
    { expected: { ...expected, headRef: "main" } },
    { expected: { ...expected, headRef: "refs/heads/feat" } },
    { expected: { ...expected, prNumber: 0 } },
    { expected: { ...expected, prNumber: 1878.5 } },
    { expected: { ...expected, prNumber: "1878" } },
    { expected: { ...expected, commitSha: "A".repeat(40) } },
    { expected: { ...expected, deploymentId: "dpl-mock" } },
    { deployment: { ...deployment, id: "dpl_other" } },
    { deployment: { ...deployment, id: "dpl-mock" } },
    ...[
      "https://deskohub-mock.vercel.app/",
      "https://deskohub-mock.vercel.app/path",
      "https://Deskohub-mock.vercel.app",
      "https://deskohub-mock.vercel.app:443",
      "https://deskohub-mock.vercel.app.",
      "http://deskohub-mock.vercel.app",
      "https://deskohub-git-feat-preview.vercel.app",
      "https://deskohub.example",
      "https://user@deskohub-mock.vercel.app",
      " https://deskohub-mock.vercel.app",
      "",
    ].map((origin) => ({ deployment: { ...deployment, origin } })),
  ]) {
    expect(untypedEncode({ ...binding, ...change })).toBeUndefined();
  }
});

const throwingGetter = <Value extends object>(target: Value, key: string) =>
  Object.defineProperty(target, key, {
    enumerable: true,
    get: () => {
      throw new Error("secret-token-from-getter");
    },
  });

test("accepts only plain own enumerable data fields and never runs getters", () => {
  let getterCalls = 0;
  const counted = <Value>(value: Value) => ({
    enumerable: true,
    get: () => {
      getterCalls += 1;
      return value;
    },
  });
  const inherited = Object.create({ origin: deployment.origin });
  inherited.id = deployment.id;
  class Deployment {
    id = deployment.id;
    origin = deployment.origin;
  }
  const throwingProxy = new Proxy(
    {},
    {
      ownKeys: () => {
        throw new Error("secret-token-from-trap");
      },
    }
  );
  const symbolExtra = { ...deployment, [Symbol("hidden")]: "x" };
  const hiddenExtra = Object.defineProperty({ ...deployment }, "hidden", {
    value: "x",
    enumerable: false,
  });
  const hiddenField = Object.defineProperty({ id: deployment.id }, "origin", {
    value: deployment.origin,
    enumerable: false,
  });
  for (const input of [
    undefined,
    null,
    "binding",
    [expected, deployment],
    throwingProxy,
    { ...binding, extra: "secret-token-extra" },
    { expected },
    Object.create(binding),
    { ...binding, deployment: inherited },
    { ...binding, deployment: new Deployment() },
    { ...binding, deployment: symbolExtra },
    { ...binding, deployment: hiddenExtra },
    { ...binding, deployment: hiddenField },
    { ...binding, deployment: throwingProxy },
    { ...binding, expected: { ...expected, extra: "secret-token-extra" } },
    { ...binding, expected: throwingGetter({ ...expected }, "commitSha") },
    throwingGetter({ deployment }, "expected"),
    {
      ...binding,
      deployment: Object.defineProperty({ id: deployment.id }, "origin", {
        ...counted(deployment.origin),
      }),
    },
    {
      ...binding,
      expected: Object.defineProperties(
        {},
        {
          ...Object.fromEntries(
            Object.entries(expected).map(([key, value]) => [
              key,
              counted(value),
            ])
          ),
        }
      ),
    },
  ]) {
    expect(untypedEncode(input)).toBeUndefined();
  }
  expect(getterCalls).toBe(0);
});

test("reads input once, so later mutation changes nothing", () => {
  const input = { expected: { ...expected }, deployment: { ...deployment } };
  const bytes = encodePreviewEnvironmentBinding(input);
  input.expected.commitSha = "c".repeat(40);
  input.deployment.origin = "https://moved-mock.vercel.app";
  expect(bytes).toEqual(encoded());
  if (!bytes) throw new Error("expected bytes");
  const decoded = decodePreviewEnvironmentBinding(bytes);
  bytes.fill(0x20);
  expect(decoded).toEqual(binding);
  expect(decodePreviewEnvironmentBinding(bytes)).toBeUndefined();
});

test("returns a deeply frozen binding", () => {
  const decoded = decodePreviewEnvironmentBinding(encoded());
  if (!decoded) throw new Error("expected a binding");
  expect(Object.isFrozen(decoded)).toBe(true);
  expect(Object.isFrozen(decoded.expected)).toBe(true);
  expect(Object.isFrozen(decoded.deployment)).toBe(true);
  expect(
    Reflect.set(decoded.deployment, "origin", "https://x.vercel.app")
  ).toBe(false);
  expect(Reflect.set(decoded, "extra", true)).toBe(false);
  expect(decoded.deployment.origin).toBe(deployment.origin);
});

test("decodes only the exact canonical bytes", () => {
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...bytesOf(canonical)]);
  const invalidUtf8 = bytesOf(canonical);
  invalidUtf8[invalidUtf8.length - 3] = 0xff;
  const overlong = new Uint8Array([
    ...bytesOf(canonical.slice(0, -2)),
    0xc0,
    0xa2,
    ...bytesOf("}}"),
  ]);
  const parsed = JSON.parse(canonical);
  const drifted = [
    JSON.stringify(parsed, null, 2),
    `${canonical}\n`,
    ` ${canonical}`,
    `${canonical}{}`,
    `${canonical}${" ".repeat(4096)}`,
    canonical.replace('"schema"', '"schema":"x","schema"'),
    canonical.replace('"id":"dpl_mock"', '"id":"dpl_mock","id":"dpl_mock"'),
    canonical.replace('"https:', '"\\u0068ttps:'),
    canonical.replace("1878", "1878.0"),
    canonical.replace("1878", "1.878e3"),
    canonical.replace("/v1", "/v2"),
    canonical.replace('"deployment":{', '"deployment":{"__proto__":{},'),
    canonical.replace(',"origin":"https://deskohub-mock.vercel.app"', ""),
    canonical.replace('dpl_mock","origin', 'dpl_other","origin'),
    JSON.stringify({
      expected: parsed.expected,
      schema: parsed.schema,
      deployment: parsed.deployment,
    }),
    JSON.stringify({ ...parsed, extra: true }),
  ];
  for (const text of drifted) {
    expect(text).not.toBe(canonical);
    expect(decodePreviewEnvironmentBinding(bytesOf(text))).toBeUndefined();
  }
  for (let end = 0; end < canonical.length; end += 1) {
    expect(
      decodePreviewEnvironmentBinding(bytesOf(canonical.slice(0, end)))
    ).toBeUndefined();
  }
  for (const bytes of [bom, invalidUtf8, overlong]) {
    expect(decodePreviewEnvironmentBinding(bytes)).toBeUndefined();
  }
});

test("rejects anything but a bounded Uint8Array", () => {
  const view = bytesOf(canonical);
  const sharedOffset = new Uint8Array(view.length + 2);
  sharedOffset.set(view, 1);
  expect(decodePreviewEnvironmentBinding(sharedOffset.subarray(1, -1))).toEqual(
    binding
  );
  const oversized = new Uint8Array(4097);
  oversized.set(view);
  for (const input of [
    undefined,
    null,
    canonical,
    [...view],
    view.buffer,
    new DataView(view.buffer),
    new Int8Array(view.buffer),
    new Proxy(view, {}),
    oversized,
    new Uint8Array(),
  ]) {
    expect(untypedDecode(input)).toBeUndefined();
  }
});
