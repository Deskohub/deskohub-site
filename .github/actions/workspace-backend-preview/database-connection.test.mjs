import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isDirectEndpointHost, isPooledEndpointHost, isPreviewConnectionPair, isWriterConnection } from "./database-connection.mjs";
import { verifiedDatabaseEndpoint } from "./discover-neon.mjs";
import { previewDatabaseEndpoint } from "../../../packages/workspace-cloud-run/src/preview-identity.mjs";

// Synthetic endpoints and stub passwords only.
const region = "c-2.eu-central-1.aws.neon.tech";
const endpointId = "ep-synthetic-sun-1";
const siblingId = "ep-synthetic-moon-2";
const directHost = (id = endpointId, rest = region) => `${id}.${rest}`;
const pooledHost = (id = endpointId, rest = region) => `${id}-pooler.${rest}`;
const uri = (host, { user = "neondb_owner", password = "npg_stubPassword0", port = "", database = "neondb", query = "sslmode=require" } = {}) =>
  `postgresql://${user}:${password}@${host}${port}/${database}${query === null ? "" : `?${query}`}`;
const fingerprint = (id = endpointId, rest = region) =>
  verifiedDatabaseEndpoint({ branchId: "br-synthetic-1", endpointId: id, pooledHost: pooledHost(id, rest) });
const pair = (change = {}) => ({
  direct: uri(directHost()),
  pooled: uri(pooledHost()),
  databaseEndpoint: fingerprint(),
  ...change,
});

describe("isPreviewConnectionPair", () => {
  test("accepts the direct and pooled owner URIs of the verified writer", () => {
    assert.match(fingerprint(), /^[0-9a-f]{64}$/);
    assert.equal(isPreviewConnectionPair(pair()), true);
  });

  test("accepts independent TLS parameters, explicit standard ports and different passwords", () => {
    const variants = [
      { direct: uri(directHost(), { query: "sslmode=require&channel_binding=require" }) },
      { pooled: uri(pooledHost(), { query: "channel_binding=require&sslmode=require" }) },
      {
        direct: uri(directHost(), { query: "channel_binding=require&sslmode=require" }),
        pooled: uri(pooledHost(), { query: "sslmode=require&channel_binding=require" }),
      },
      { direct: uri(directHost(), { port: ":5432" }) },
      { pooled: uri(pooledHost(), { port: ":5432" }) },
      { direct: uri(directHost(), { password: "npg_stubPassword1" }) },
    ];
    for (const change of variants) assert.equal(isPreviewConnectionPair(pair(change)), true, JSON.stringify(change));
  });

  test("refuses swapped, substituted or sibling connections", () => {
    const siblingDirect = uri(directHost(siblingId));
    const siblingPooled = uri(pooledHost(siblingId));
    const cases = [
      { direct: uri(pooledHost()), pooled: uri(directHost()) },
      { direct: uri(pooledHost()) },
      { pooled: uri(directHost()) },
      { direct: siblingDirect },
      { pooled: siblingPooled },
      { direct: siblingDirect, pooled: siblingPooled },
      { databaseEndpoint: fingerprint(siblingId) },
      { direct: uri(directHost(endpointId, "c-3.eu-central-1.aws.neon.tech")) },
      { pooled: uri(pooledHost(endpointId, "c-3.eu-central-1.aws.neon.tech")) },
    ];
    for (const change of cases) assert.equal(isPreviewConnectionPair(pair(change)), false, JSON.stringify(change));
    // The sibling's own pair is valid only with the sibling's fingerprint.
    assert.equal(isPreviewConnectionPair({ direct: siblingDirect, pooled: siblingPooled, databaseEndpoint: fingerprint(siblingId) }), true);
  });

  test("refuses hosts that are not one writer's direct and pooled pair", () => {
    const cases = [
      // Pooler suffix doubled, misplaced or on another label.
      [directHost(`${endpointId}-pooler`), pooledHost(`${endpointId}-pooler`)],
      [directHost(), `${endpointId}-pooler-pooler.${region}`],
      [directHost(), `${endpointId}.pooler.${region}`],
      [directHost(endpointId, `x-pooler.${region}`), pooledHost(endpointId, `x-pooler.${region}`)],
      // Not a Neon endpoint host.
      ["db-synthetic-1.c-2.eu-central-1.aws.neon.tech", "db-synthetic-1-pooler.c-2.eu-central-1.aws.neon.tech"],
      [directHost(endpointId, "neon.tech"), pooledHost(endpointId, "neon.tech")],
      [directHost(endpointId, "c-2.eu-central-1.aws.neon.tech.example"), pooledHost(endpointId, "c-2.eu-central-1.aws.neon.tech.example")],
      [directHost(endpointId, "c-2.eu-central-1.aws.neon-tech.example"), pooledHost(endpointId, "c-2.eu-central-1.aws.neon-tech.example")],
      // Malformed DNS labels.
      [directHost("ep--synthetic"), pooledHost("ep--synthetic")],
      [directHost(endpointId, "c-2..aws.neon.tech"), pooledHost(endpointId, "c-2..aws.neon.tech")],
      [directHost(endpointId, "-c2.eu-central-1.aws.neon.tech"), pooledHost(endpointId, "-c2.eu-central-1.aws.neon.tech")],
      [directHost(endpointId, `${"a".repeat(64)}.aws.neon.tech`), pooledHost(endpointId, `${"a".repeat(64)}.aws.neon.tech`)],
      [`${directHost()}.`, `${pooledHost()}.`],
      [directHost().toUpperCase(), pooledHost().toUpperCase()],
      [`.${directHost()}`, `.${pooledHost()}`],
      ["127.0.0.1", "127.0.0.1"],
      [`[::1]`, `[::1]`],
    ];
    // Each case carries the pooled URI's own fingerprint where it has one, so
    // only the host grammar can refuse it.
    for (const [direct, pooled] of cases) {
      const databaseEndpoint = previewDatabaseEndpoint(uri(pooled)) ?? fingerprint();
      assert.equal(isPreviewConnectionPair({ direct: uri(direct), pooled: uri(pooled), databaseEndpoint }), false, `${direct} ${pooled}`);
    }
    // A later `-pooler.` label: the pooled fingerprint, the direct one, and
    // hosts whose fingerprints agree but differ in more than the first label.
    const rest = `x-pooler.${region}`;
    const pairedHosts = { direct: uri(directHost(endpointId, rest)), pooled: uri(pooledHost(endpointId, rest)) };
    assert.equal(isPreviewConnectionPair({ ...pairedHosts, databaseEndpoint: fingerprint(endpointId, rest) }), false);
    assert.equal(isPreviewConnectionPair({ ...pairedHosts, databaseEndpoint: fingerprint(endpointId, `x.${region}`) }), false);
    assert.equal(
      isPreviewConnectionPair({
        direct: uri(directHost(endpointId, rest)),
        pooled: uri(pooledHost(endpointId, `x.${region}`)),
        databaseEndpoint: fingerprint(endpointId, `x.${region}`),
      }),
      false,
    );
    // A host longer than 253 characters, made of valid labels.
    const long = `${Array.from({ length: 4 }, () => "a".repeat(60)).join(".")}.neon.tech`;
    assert.equal(isPreviewConnectionPair(pair({ direct: uri(directHost(endpointId, long)), pooled: uri(pooledHost(endpointId, long)) })), false);
  });

  test("refuses either URI when it breaks the canonical owner grammar", () => {
    const malformed = (host) => [
      uri(host).replace("postgresql:", "postgres:"),
      uri(host).replace("postgresql:", "POSTGRESQL:"),
      uri(host).replace("postgresql:", "https:"),
      uri(host, { user: "other_role" }),
      uri(host, { user: "neondb%5Fowner" }),
      uri(host).replace(":npg_stubPassword0@", "@"),
      uri(host, { password: "" }),
      uri(host, { password: "npg%5Fstub" }),
      uri(host, { password: "a".repeat(1100) }),
      uri(host).replace("@", "@evil.example@"),
      uri(host, { port: ":5433" }),
      uri(host, { port: ":05432" }),
      uri(host, { port: ":" }),
      uri(host, { database: "otherdb" }),
      uri(host, { database: "neondb/" }),
      uri(host, { database: "%6Eeondb" }),
      uri(host, { query: null }),
      uri(host, { query: "" }),
      uri(host, { query: "sslmode=prefer" }),
      uri(host, { query: "channel_binding=require" }),
      uri(host, { query: "sslmode=require&channel_binding=prefer" }),
      uri(host, { query: "sslmode=require&sslmode=require" }),
      uri(host, { query: "sslmode=require&options=x" }),
      uri(host, { query: "sslmode=require&host=evil.example" }),
      uri(host, { query: "sslmode=require&hostaddr=a" }),
      uri(host, { query: "sslmode=require&port=a" }),
      uri(host, { query: "sslmode=require&dbname=a" }),
      uri(host, { query: "sslmode=require&" }),
      uri(host, { query: "sslmode%3Drequire" }),
      `${uri(host)}#x`,
      `${uri(host)}#`,
      `${uri(host)}\n`,
      ` ${uri(host)}`,
      `${uri(host)};`,
      uri(host).replace("//", "\\\\"),
      uri(host).replace("@", "@evil.example:5432/neondb?x=@"),
    ];
    for (const direct of malformed(directHost())) {
      assert.equal(isPreviewConnectionPair(pair({ direct })), false, direct);
    }
    for (const pooled of malformed(pooledHost())) {
      assert.equal(isPreviewConnectionPair(pair({ pooled })), false, pooled);
    }
  });

  test("refuses a fingerprint that is not the verified writer's", () => {
    const cases = [
      "0".repeat(64),
      fingerprint().toUpperCase(),
      `${fingerprint()}0`,
      fingerprint().slice(1),
      "",
      undefined,
      null,
      7,
      [fingerprint()],
      new String(fingerprint()),
    ];
    for (const databaseEndpoint of cases) assert.equal(isPreviewConnectionPair(pair({ databaseEndpoint })), false, String(databaseEndpoint));
  });

  test("refuses non-string URIs", () => {
    for (const value of [undefined, null, 7, [uri(directHost())], new String(uri(directHost())), new URL(uri(directHost()))]) {
      assert.equal(isPreviewConnectionPair(pair({ direct: value })), false);
      assert.equal(isPreviewConnectionPair(pair({ pooled: value })), false);
    }
  });

  test("refuses inputs that are not exactly three plain own data fields, without invoking accessors", () => {
    let reads = 0;
    const getter = (name) => {
      const input = pair();
      const value = input[name];
      Object.defineProperty(input, name, { enumerable: true, get: () => { reads += 1; return value; } });
      return input;
    };
    const hidden = (name) => {
      const input = pair();
      Object.defineProperty(input, name, { enumerable: false, value: input[name] });
      return input;
    };
    const inherited = Object.assign(Object.create(pair()), {});
    const { databaseEndpoint, ...twoFields } = pair();
    const nullPrototype = Object.assign(Object.create(null), pair());
    class Input {
      constructor() {
        Object.assign(this, pair());
      }
    }
    const throwingProxy = new Proxy(pair(), {
      getOwnPropertyDescriptor: () => { throw new Error("trap"); },
      ownKeys: () => { throw new Error("trap"); },
      getPrototypeOf: () => { throw new Error("trap"); },
    });
    const cases = [
      undefined,
      null,
      "",
      uri(directHost()),
      [],
      [uri(directHost()), uri(pooledHost()), databaseEndpoint],
      {},
      twoFields,
      { ...pair(), extra: undefined },
      { ...pair(), [Symbol("extra")]: true },
      { direct: uri(directHost()), pooled: uri(pooledHost()), databaseendpoint: databaseEndpoint },
      getter("direct"),
      getter("pooled"),
      getter("databaseEndpoint"),
      hidden("direct"),
      hidden("databaseEndpoint"),
      inherited,
      nullPrototype,
      new Input(),
      throwingProxy,
    ];
    for (const input of cases) assert.equal(isPreviewConnectionPair(input), false);
    assert.equal(reads, 0);
    assert.equal(isPreviewConnectionPair(), false);
  });

  test("returns only a boolean and leaves the input unchanged", () => {
    const input = Object.freeze(pair());
    assert.equal(isPreviewConnectionPair(input), true);
    assert.deepEqual(input, pair());
    assert.equal(typeof isPreviewConnectionPair(pair({ direct: "x" })), "boolean");
  });
});

test("a direct endpoint name is checked independently of pooler label length", () => {
  assert.equal(isDirectEndpointHost(directHost()), true);
  assert.equal(isDirectEndpointHost(directHost(`ep-${"a".repeat(60)}`)), true);
  for (const host of [
    directHost(`ep-${"a".repeat(61)}`),
    directHost("ep-a", "other-pooler.c-2.eu-central-1.aws.neon.tech"),
    pooledHost(), directHost("ep--a"), directHost("ep-abc", "neon.tech"),
    directHost("ep-abc", "c-3..neon.tech"), directHost("ep-abc", "c-2.aws.neon.tech.invalid"),
    "", null, undefined, {}, new String(directHost())
  ]) assert.equal(isDirectEndpointHost(host), false);
});

describe("isPooledEndpointHost", () => {
  test("accepts only the endpoint's pooler label under canonical Neon labels", () => {
    assert.equal(isPooledEndpointHost(endpointId, pooledHost()), true);
    const cases = [
      [endpointId, directHost()],
      [endpointId, pooledHost(siblingId)],
      [`${endpointId}-pooler`, pooledHost(`${endpointId}-pooler`)],
      ["ep-", pooledHost("ep-")],
      ["db-synthetic-1", pooledHost("db-synthetic-1")],
      [endpointId, pooledHost(endpointId, "neon.tech")],
      [endpointId, pooledHost(endpointId, "aws.neonx.tech")],
      [endpointId, pooledHost(endpointId, "aws.neon.techx")],
      [endpointId, pooledHost(endpointId, "aws.neon.tech.example")],
      [endpointId, pooledHost(endpointId, "c-2..neon.tech")],
      [endpointId, pooledHost(endpointId, "c_2.aws.neon.tech")],
      [endpointId, pooledHost(endpointId, `${Array.from({ length: 4 }, () => "a".repeat(60)).join(".")}.neon.tech`)],
      [endpointId, pooledHost().toUpperCase()],
      [undefined, pooledHost()],
      [endpointId, undefined],
      [new String(endpointId), pooledHost()],
    ];
    for (const [id, host] of cases) assert.equal(isPooledEndpointHost(id, host), false, `${id} ${host}`);
  });
});

describe("isWriterConnection", () => {
  test("keeps accepting only the canonical pooled URI of the writer", () => {
    const pooled = uri(pooledHost());
    assert.equal(isWriterConnection(pooled, fingerprint()), true);
    assert.equal(isWriterConnection(pooled, fingerprint(), pooledHost()), true);
    assert.equal(isWriterConnection(uri(pooledHost(), { query: "channel_binding=require&sslmode=require" }), fingerprint()), true);
    assert.equal(isWriterConnection(pooled, fingerprint(), pooledHost(siblingId)), false);
    assert.equal(isWriterConnection(pooled, fingerprint(siblingId)), false);
    assert.equal(isWriterConnection(pooled, undefined), false);
    assert.equal(isWriterConnection(uri(directHost()), fingerprint()), false);
    assert.equal(isWriterConnection(`${pooled}#x`, fingerprint()), false);
    assert.equal(isWriterConnection(uri(pooledHost(), { port: ":5433" }), fingerprint()), false);
  });
});
