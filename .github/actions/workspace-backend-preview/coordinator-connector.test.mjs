import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import { previewDatabaseEndpoint } from "../../../packages/workspace-cloud-run/src/preview-identity.mjs";
import { leaseQuery, poolName } from "./branch-lease.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import {
  coordinatorApplicationName,
  coordinatorDatabase,
  coordinatorRole,
  createCoordinatorConnector,
  sessionCheckQuery,
} from "./coordinator-connector.mjs";

// Synthetic coordinator host and stub password only. Never use live credentials.
const region = "c-2.eu-central-1.aws.neon.tech";
const endpointId = "ep-synthetic-coord-1";
const siblingId = "ep-synthetic-coord-2";
const directHost = (id = endpointId, rest = region) => `${id}.${rest}`;
const pooledHost = (id = endpointId, rest = region) => `${id}-pooler.${rest}`;
const defaultPassword = "npg_stubCoordinatorPass0";
const uri = (
  host = directHost(),
  {
    protocol = "postgresql:",
    user = coordinatorRole,
    password = defaultPassword,
    port = "",
    database = coordinatorDatabase,
    query = "sslmode=verify-full",
  } = {},
) => `${protocol}//${user}:${password}@${host}${port}/${database}${query === null ? "" : `?${query}`}`;
const endpointDigest = (host = directHost(), database = coordinatorDatabase) =>
  previewDatabaseEndpoint(`postgresql://${host}/${database}`);

const validSessionRow = () => ({
  current_database: coordinatorDatabase,
  session_role: coordinatorRole,
  effective_role: coordinatorRole,
  primary_server: true,
  default_transaction_read_only: "on",
  transaction_read_only: "on",
});

const leaseOwner = (branch) => ({
  repository: "Deskohub/deskohub-site",
  run_id: "818",
  run_attempt: "1",
  preview_branch: branch,
});

const primaryQuery = "SELECT NOT pg_catalog.pg_is_in_recovery() AS primary_server";

function createFakePg({
  sessionResult = () => ({ rows: [validSessionRow()] }),
  failAt,
  failError = (stage) => new Error(`private failure at ${stage} for ${uri()}`),
  emitErrorAt,
  endError,
  mutateConfig,
  returnMalformedClient,
  throwInConstructor,
  leaseRows = (branch) => [
    { ...leaseOwner(branch), pool_name: poolName, shard_count: 3, allocated_shard: 2, acquired: true },
  ],
} = {}) {
  const instances = [];

  class FakeClient extends EventEmitter {
    constructor(config) {
      super();
      if (throwInConstructor) throw failError("constructor");
      const record = {
        config,
        configSnapshot: {
          ...config,
          ssl: config?.ssl ? { ...config.ssl } : config?.ssl,
        },
        steps: [],
        ended: false,
        endCalls: 0,
      };
      instances.push(record);
      if (mutateConfig) mutateConfig(config);
      if (returnMalformedClient) return returnMalformedClient(record);

      this.connect = async () => {
        record.steps.push("connect");
        if (emitErrorAt === "connect") this.emit("error", failError("connect-event"));
        if (failAt === "connect") throw failError("connect");
      };

      this.query = async (sql, values) => {
        record.steps.push(sql);
        if (sql === sessionCheckQuery) {
          if (emitErrorAt === "session") this.emit("error", failError("session-event"));
          if (failAt === "session") throw failError("session");
          return sessionResult();
        }
        if (sql === primaryQuery) {
          if (emitErrorAt === "primary") this.emit("error", failError("primary-event"));
          return { rows: [{ primary_server: true }] };
        }
        if (sql === leaseQuery) {
          if (emitErrorAt === "lease") this.emit("error", failError("lease-event"));
          const [, branch] = values;
          return { rows: leaseRows(branch) };
        }
        if (sql === "ROLLBACK" && emitErrorAt === "rollback") {
          this.emit("error", failError("rollback-event"));
        }
        return { rows: [] };
      };

      this.end = async () => {
        record.steps.push("end");
        record.ended = true;
        record.endCalls += 1;
        if (emitErrorAt === "end") this.emit("error", failError("end-event"));
        if (endError) throw endError;
      };
    }
  }

  return { Client: FakeClient, instances };
}

const validInput = (Client, overrides = {}) => ({
  Client,
  connectionString: uri(),
  expectedEndpoint: endpointDigest(),
  ...overrides,
});

const assertSanitizedError = (error, secrets = [directHost(), defaultPassword, coordinatorRole, coordinatorDatabase]) => {
  assert.ok(error instanceof Error);
  assert.equal(error.cause, undefined);
  for (const secret of secrets) {
    assert.equal(error.message.includes(secret), false, `error leaked ${secret}: ${error.message}`);
  }
};

describe("createCoordinatorConnector", () => {
  test("opens a fresh verified read-only client per read and integrates with createLeaseReader", async () => {
    const { Client, instances } = createFakePg();
    const connectCoordinator = createCoordinatorConnector(validInput(Client));
    assert.equal(typeof connectCoordinator, "function");

    const readLease = createLeaseReader(connectCoordinator);
    assert.equal(typeof readLease, "function");

    const branches = ["feat/preview-a", "feat/preview-b"];
    const leases = await Promise.all(branches.map((branch) => readLease(branch)));
    assert.deepEqual(leases, branches.map(leaseOwner));

    assert.equal(instances.length, 2);
    const expectedSteps = [
      "connect",
      sessionCheckQuery,
      "BEGIN READ ONLY",
      "SET LOCAL statement_timeout = '5s'",
      primaryQuery,
      leaseQuery,
      "ROLLBACK",
      "end",
    ];
    for (const instance of instances) {
      assert.deepEqual(instance.steps, expectedSteps);
      assert.equal(instance.ended, true);
      assert.equal(instance.endCalls, 1);
      assert.equal("connectionString" in instance.configSnapshot, false);
      assert.equal(instance.configSnapshot.host, directHost());
      assert.equal(instance.configSnapshot.port, 5432);
      assert.equal(instance.configSnapshot.user, coordinatorRole);
      assert.equal(instance.configSnapshot.password, defaultPassword);
      assert.equal(instance.configSnapshot.database, coordinatorDatabase);
      assert.equal(instance.configSnapshot.application_name, coordinatorApplicationName);
      assert.equal(instance.configSnapshot.fallback_application_name, coordinatorApplicationName);
      assert.equal(instance.configSnapshot.options, "-c default_transaction_read_only=on");
      assert.equal(instance.configSnapshot.client_encoding, "UTF8");
      assert.equal(instance.configSnapshot.keepAlive, false);
      assert.equal(instance.configSnapshot.sslnegotiation, "postgres");
      assert.equal(instance.configSnapshot.enableChannelBinding, true);
      assert.equal(instance.configSnapshot.connectionTimeoutMillis, 10_000);
      assert.equal(instance.configSnapshot.query_timeout, 5_000);
      assert.equal(instance.configSnapshot.statement_timeout, 5_000);
      assert.equal(instance.configSnapshot.lock_timeout, 5_000);
      assert.equal(instance.configSnapshot.idle_in_transaction_session_timeout, 5_000);
      assert.equal(instance.configSnapshot.ssl.rejectUnauthorized, true);
      assert.equal(instance.configSnapshot.ssl.servername, directHost());
      assert.equal(instance.configSnapshot.ssl.minVersion, "TLSv1.2");
      assert.equal(typeof instance.configSnapshot.ssl.checkServerIdentity, "function");
    }
  });

  test("enforces strict TLS server identity checks against the pinned direct host", async () => {
    const { Client, instances } = createFakePg();
    const connectCoordinator = createCoordinatorConnector(validInput(Client));
    const client = await connectCoordinator();
    await client.end();

    const { checkServerIdentity } = instances[0].configSnapshot.ssl;
    assert.equal(checkServerIdentity(directHost(), { subjectaltname: `DNS:${directHost()}` }), undefined);
    assert.equal(checkServerIdentity(directHost(), { subjectaltname: `DNS:*.${region}` }), undefined);
    assert.ok(checkServerIdentity(directHost(), { subjectaltname: `DNS:${directHost(siblingId)}` }) instanceof Error);
    assert.ok(checkServerIdentity(directHost(), { subjectaltname: "DNS:*.neon.tech" }) instanceof Error);
    assert.ok(checkServerIdentity(directHost(siblingId), { subjectaltname: `DNS:${directHost(siblingId)}` }) instanceof Error);
  });

  test("accepts canonical TLS modes and the optional explicit port 5432", async () => {
    const variants = [
      uri(directHost(), { query: "sslmode=require" }),
      uri(directHost(), { query: "sslmode=verify-full" }),
      uri(directHost(), { port: ":5432", query: "sslmode=verify-full" }),
    ];
    for (const connectionString of variants) {
      const { Client, instances } = createFakePg();
      const connectCoordinator = createCoordinatorConnector(validInput(Client, { connectionString }));
      assert.equal(typeof connectCoordinator, "function", connectionString);
      const client = await connectCoordinator();
      await client.end();
      assert.equal(instances[0].configSnapshot.host, directHost());
      assert.equal(instances[0].configSnapshot.port, 5432);
      assert.equal(instances[0].configSnapshot.ssl.rejectUnauthorized, true);
    }

    // Follows the previewDatabaseEndpoint digest convention (same digest for direct and pooled host).
    const { Client } = createFakePg();
    const pooledDigest = endpointDigest(pooledHost());
    assert.equal(pooledDigest, endpointDigest(directHost()));
    const fromPooledDigest = createCoordinatorConnector(validInput(Client, { expectedEndpoint: pooledDigest }));
    assert.equal(typeof fromPooledDigest, "function");
    const client = await fromPooledDigest();
    await client.end();
  });

  test("checks the pin and lengths of the direct host itself", async () => {
    const { Client, instances } = createFakePg();
    const host = directHost(`ep-${"a".repeat(60)}`);
    const connect = createCoordinatorConnector(validInput(Client, {
      connectionString: uri(host), expectedEndpoint: endpointDigest(host),
    }));
    assert.equal(typeof connect, "function");
    const client = await connect();
    await client.end();
    assert.equal(instances[0].configSnapshot.host, host);
  });

  test("snapshots input once and isolates each Client config from caller or constructor mutation", async () => {
    const { Client, instances } = createFakePg({
      mutateConfig: (config) => {
        config.host = "mutated.example";
        config.user = "neondb_owner";
        config.ssl.rejectUnauthorized = false;
      },
    });
    const input = validInput(Client);
    const connectCoordinator = createCoordinatorConnector(input);
    input.connectionString = uri(directHost(siblingId));
    input.expectedEndpoint = endpointDigest(directHost(siblingId));
    input.Client = null;

    const first = await connectCoordinator({ host: "override.example", user: "postgres" });
    await first.end();
    const second = await connectCoordinator();
    await second.end();

    assert.equal(instances.length, 2);
    for (const instance of instances) {
      assert.equal(instance.configSnapshot.host, directHost());
      assert.equal(instance.configSnapshot.user, coordinatorRole);
      assert.equal(instance.configSnapshot.ssl.rejectUnauthorized, true);
    }
  });

  test("refuses non-plain inputs, extra or missing fields, and getters without invoking accessors or Client", () => {
    let constructed = 0;
    class CountingClient {
      constructor() {
        constructed += 1;
      }
    }
    let getterReads = 0;
    const withGetter = (name) => {
      const input = validInput(CountingClient);
      const value = input[name];
      Object.defineProperty(input, name, {
        enumerable: true,
        get: () => {
          getterReads += 1;
          return value;
        },
      });
      return input;
    };
    const withHidden = (name) => {
      const input = validInput(CountingClient);
      Object.defineProperty(input, name, { enumerable: false, value: input[name] });
      return input;
    };
    const { expectedEndpoint, ...missingEndpoint } = validInput(CountingClient);
    const inherited = Object.assign(Object.create(validInput(CountingClient)), {});
    const nullProto = Object.assign(Object.create(null), validInput(CountingClient));
    class InputClass {
      constructor() {
        Object.assign(this, validInput(CountingClient));
      }
    }
    const throwingProxy = new Proxy(validInput(CountingClient), {
      getOwnPropertyDescriptor: () => {
        throw new Error("trap");
      },
      ownKeys: () => {
        throw new Error("trap");
      },
      getPrototypeOf: () => {
        throw new Error("trap");
      },
    });
    const passthroughProxy = new Proxy(validInput(CountingClient), {});

    const cases = [
      undefined,
      null,
      "",
      42,
      [],
      {},
      missingEndpoint,
      { ...validInput(CountingClient), extra: true },
      { ...validInput(CountingClient), [Symbol("extra")]: true },
      withGetter("Client"),
      withGetter("connectionString"),
      withGetter("expectedEndpoint"),
      withHidden("connectionString"),
      withHidden("expectedEndpoint"),
      inherited,
      nullProto,
      new InputClass(),
      throwingProxy,
      passthroughProxy,
      { Client: CountingClient, connectionString: uri(), expectedendpoint: expectedEndpoint },
    ];
    for (const input of cases) {
      assert.equal(createCoordinatorConnector(input), undefined);
    }
    assert.equal(createCoordinatorConnector(), undefined);
    assert.equal(getterReads, 0);
    assert.equal(constructed, 0);
  });

  test("refuses invalid Client constructors and invalid or mismatched expectedEndpoint values", () => {
    const { Client } = createFakePg();
    const badClients = [
      undefined,
      null,
      "pg",
      {},
      () => ({}),
      async () => ({}),
      ({ f() {} }).f,
      new Proxy(Client, {}),
    ];
    for (const badClient of badClients) {
      assert.equal(createCoordinatorConnector(validInput(badClient)), undefined);
    }

    const badEndpoints = [
      undefined,
      null,
      "",
      "0".repeat(64),
      endpointDigest(directHost(siblingId)),
      endpointDigest().toUpperCase(),
      `${endpointDigest()}0`,
      endpointDigest().slice(1),
      [endpointDigest()],
      new String(endpointDigest()),
    ];
    for (const expectedEndpoint of badEndpoints) {
      assert.equal(createCoordinatorConnector(validInput(Client, { expectedEndpoint })), undefined);
    }
  });

  test("refuses pooled, foreign, malformed, wrong-role, wrong-database, weak-TLS and override URLs", () => {
    const { Client } = createFakePg();
    const midPoolerHost = directHost(endpointId, `x-pooler.${region}`);
    const cases = [
      // Pooled and non-direct endpoints, even when expectedEndpoint matches the digest.
      [uri(pooledHost()), endpointDigest(directHost())],
      [uri(directHost(`${endpointId}-pooler`)), endpointDigest(directHost())],
      [uri(midPoolerHost), previewDatabaseEndpoint(uri(midPoolerHost))],
      // Foreign or malformed hosts.
      [uri("db-synthetic-1.c-2.eu-central-1.aws.neon.tech"), endpointDigest()],
      [uri(directHost(endpointId, "neon.tech")), endpointDigest()],
      [uri(directHost(endpointId, `${region}.example`)), endpointDigest()],
      [uri(directHost("ep--synthetic")), endpointDigest()],
      [uri(directHost(endpointId, "c-2..aws.neon.tech")), endpointDigest()],
      [uri(`${directHost()}.`), endpointDigest()],
      [uri(directHost().toUpperCase()), endpointDigest()],
      [uri("127.0.0.1"), endpointDigest()],
      [uri("[::1]"), endpointDigest()],
      [uri("localhost"), endpointDigest()],
      [uri(`${directHost()},${directHost(siblingId)}`), endpointDigest()],
      // Protocol, role, password, port, database violations.
      [uri(directHost(), { protocol: "postgres:" }), endpointDigest()],
      [uri(directHost(), { protocol: "POSTGRESQL:" }), endpointDigest()],
      [uri(directHost(), { protocol: "https:" }), endpointDigest()],
      [uri(directHost(), { user: "neondb_owner" }), endpointDigest()],
      [uri(directHost(), { user: "workspace_e2e_allocator" }), endpointDigest()],
      [uri(directHost(), { user: "workspace_e2e_provider_permit" }), endpointDigest()],
      [uri(directHost(), { user: "workspace%5Fe2e_lease_reader" }), endpointDigest()],
      [uri(directHost(), { user: "" }), endpointDigest()],
      [uri(directHost(), { password: "" }), endpointDigest()],
      [uri(directHost(), { password: "npg%5Fstub" }), endpointDigest()],
      [uri(directHost(), { password: "a".repeat(513) }), endpointDigest()],
      [uri(directHost(), { password: "a".repeat(1100) }), endpointDigest()],
      [uri().replace(`:${defaultPassword}@`, "@"), endpointDigest()],
      [uri(directHost(), { port: ":5433" }), endpointDigest()],
      [uri(directHost(), { port: ":05432" }), endpointDigest()],
      [uri(directHost(), { port: ":" }), endpointDigest()],
      [uri(directHost(), { database: "postgres" }), endpointDigest(directHost(), "postgres")],
      [uri(directHost(), { database: "neondb/" }), endpointDigest()],
      [uri(directHost(), { database: "%6Eeondb" }), endpointDigest()],
      // Missing, weak, duplicate or override query parameters.
      [uri(directHost(), { query: null }), endpointDigest()],
      [uri(directHost(), { query: "" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=disable" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=allow" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=prefer" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=verify-ca" }), endpointDigest()],
      [uri(directHost(), { query: "channel_binding=require" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=require&channel_binding=require" }), endpointDigest()],
      [uri(directHost(), { query: "channel_binding=require&sslmode=require" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=verify-full&channel_binding=require" }), endpointDigest()],
      [uri(directHost(), { query: "channel_binding=require&sslmode=verify-full" }), endpointDigest()],
      [uri(directHost(), { port: ":5432", query: "sslmode=require&channel_binding=require" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=require&sslmode=require" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=require&sslmode=verify-full" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=require&channel_binding=require&channel_binding=require" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=verify-full&options=-c%20default_transaction_read_only=off" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=verify-full&options=x" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=verify-full&host=evil.example" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=verify-full&hostaddr=127.0.0.1" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=verify-full&port=5433" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=verify-full&dbname=other" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=verify-full&user=neondb_owner" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=verify-full&application_name=other" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=verify-full&target_session_attrs=read-write" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=verify-full&sslrootcert=/tmp/ca.pem" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=verify-full&uselibpqcompat=true" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode=verify-full&" }), endpointDigest()],
      [uri(directHost(), { query: "sslmode%3Dverify-full" }), endpointDigest()],
      // Fragments, whitespace, trailing punctuation, non-strings.
      [`${uri()}#frag`, endpointDigest()],
      [`${uri()}#`, endpointDigest()],
      [`${uri()}\n`, endpointDigest()],
      [` ${uri()}`, endpointDigest()],
      [`${uri()};`, endpointDigest()],
      [uri().replace("//", "\\\\"), endpointDigest()],
      [null, endpointDigest()],
      [undefined, endpointDigest()],
      [new URL(uri()), endpointDigest()],
      [new String(uri()), endpointDigest()],
    ];

    for (const [connectionString, expectedEndpoint] of cases) {
      assert.equal(
        createCoordinatorConnector({ Client, connectionString, expectedEndpoint }),
        undefined,
        String(connectionString),
      );
    }
  });

  test("rejects and cleans up whenever session identity, primary or read-only checks fail", async () => {
    const getterRow = () => {
      const row = validSessionRow();
      Object.defineProperty(row, "effective_role", { enumerable: true, get: () => coordinatorRole });
      return row;
    };
    const getterRowsResult = () => {
      const result = {};
      Object.defineProperty(result, "rows", { enumerable: true, get: () => [validSessionRow()] });
      return result;
    };
    const badResults = [
      () => ({ rows: [{ ...validSessionRow(), current_database: "postgres" }] }),
      () => ({ rows: [{ ...validSessionRow(), session_role: "neondb_owner" }] }),
      () => ({ rows: [{ ...validSessionRow(), effective_role: "neondb_owner" }] }),
      () => ({ rows: [{ ...validSessionRow(), primary_server: false }] }),
      () => ({ rows: [{ ...validSessionRow(), primary_server: "true" }] }),
      () => ({ rows: [{ ...validSessionRow(), default_transaction_read_only: "off" }] }),
      () => ({ rows: [{ ...validSessionRow(), transaction_read_only: "off" }] }),
      () => ({ rows: [{ ...validSessionRow(), default_transaction_read_only: true }] }),
      () => ({ rows: [{ ...validSessionRow(), extra: "field" }] }),
      () => ({ rows: [getterRow()] }),
      () => ({ rows: [new Proxy(validSessionRow(), {})] }),
      () => getterRowsResult(),
      () => ({ rows: [] }),
      () => ({ rows: [validSessionRow(), validSessionRow()] }),
      () => ({ rows: null }),
      () => null,
      () => new Proxy({ rows: [validSessionRow()] }, {}),
    ];

    for (const sessionResult of badResults) {
      const { Client, instances } = createFakePg({ sessionResult });
      const connectCoordinator = createCoordinatorConnector(validInput(Client));
      await assert.rejects(connectCoordinator, (error) => {
        assertSanitizedError(error);
        return true;
      });
      assert.equal(instances.length, 1);
      assert.deepEqual(instances[0].steps, ["connect", sessionCheckQuery, "end"]);
      assert.equal(instances[0].ended, true);
      assert.equal(instances[0].endCalls, 1);

      const readLease = createLeaseReader(connectCoordinator);
      assert.equal(await readLease("feat/preview"), undefined);
    }
  });

  test("cleans up failures without leaking connection data, even when end() also fails", async () => {
    for (const failAt of ["connect", "session"]) {
      for (const endError of [undefined, new Error(`cleanup failure ${uri()}`)]) {
        const { Client, instances } = createFakePg({ failAt, endError });
        const connectCoordinator = createCoordinatorConnector(validInput(Client));
        await assert.rejects(connectCoordinator, (error) => {
          assertSanitizedError(error);
          return true;
        });
        assert.equal(instances.length, 1);
        assert.equal(instances[0].ended, true);
        assert.equal(instances[0].endCalls, 1);
        assert.deepEqual(
          instances[0].steps,
          failAt === "connect" ? ["connect", "end"] : ["connect", sessionCheckQuery, "end"],
        );
      }
    }

    const { Client: ThrowingClient } = createFakePg({ throwInConstructor: true });
    const throwingConnector = createCoordinatorConnector(validInput(ThrowingClient));
    await assert.rejects(throwingConnector, (error) => {
      assertSanitizedError(error);
      return true;
    });

    const malformedEndCalls = [];
    const { Client: MalformedClient } = createFakePg({
      returnMalformedClient: () => ({
        end: async () => {
          malformedEndCalls.push("end");
        },
      }),
    });
    const malformedConnector = createCoordinatorConnector(validInput(MalformedClient));
    await assert.rejects(malformedConnector, (error) => {
      assertSanitizedError(error);
      return true;
    });
    assert.deepEqual(malformedEndCalls, ["end"]);

    const { Client: ThrowingEndGetterClient } = createFakePg({
      returnMalformedClient: () =>
        Object.defineProperty({}, "end", {
          enumerable: true,
          get: () => {
            throw new Error(`secret end getter ${uri()}`);
          },
        }),
    });
    const throwingEndGetterConnector = createCoordinatorConnector(validInput(ThrowingEndGetterClient));
    await assert.rejects(throwingEndGetterConnector, (error) => {
      assertSanitizedError(error);
      return true;
    });
  });

  test("handles pg error events during connect, verification, cleanup and handoff without uncaught crashes", async () => {
    // Error during connect skips session verification, ends client, rejects sanitized.
    for (const failAt of [undefined, "connect"]) {
      const { Client, instances } = createFakePg({ emitErrorAt: "connect", failAt });
      const connectCoordinator = createCoordinatorConnector(validInput(Client));
      await assert.rejects(connectCoordinator, (error) => {
        assertSanitizedError(error);
        return true;
      });
      assert.deepEqual(instances[0].steps, ["connect", "end"]);
      assert.equal(instances[0].endCalls, 1);
    }

    // Error during session verification ends client and rejects sanitized.
    {
      const { Client, instances } = createFakePg({ emitErrorAt: "session" });
      const connectCoordinator = createCoordinatorConnector(validInput(Client));
      await assert.rejects(connectCoordinator, (error) => {
        assertSanitizedError(error);
        return true;
      });
      assert.deepEqual(instances[0].steps, ["connect", sessionCheckQuery, "end"]);
    }

    // Error during failure cleanup end() does not crash unhandled.
    {
      const { Client, instances } = createFakePg({ failAt: "session", emitErrorAt: "end" });
      const connectCoordinator = createCoordinatorConnector(validInput(Client));
      await assert.rejects(connectCoordinator, (error) => {
        assertSanitizedError(error);
        return true;
      });
      assert.deepEqual(instances[0].steps, ["connect", sessionCheckQuery, "end"]);
    }

    // Error emitted immediately after handoff (before caller attaches its own listener) never throws unhandled.
    {
      const { Client } = createFakePg();
      const connectCoordinator = createCoordinatorConnector(validInput(Client));
      const client = await connectCoordinator();
      assert.doesNotThrow(() => client.emit("error", new Error(`post-handoff failure ${uri()}`)));
      await client.end();
    }

    // Through createLeaseReader, an error emitted during the lease query still invalidates the lease.
    {
      const { Client, instances } = createFakePg({ emitErrorAt: "lease" });
      const readLease = createLeaseReader(createCoordinatorConnector(validInput(Client)));
      assert.equal(await readLease("feat/preview"), undefined);
      assert.equal(instances.length, 1);
      assert.equal(instances[0].ended, true);
    }
  });
});
