import { describe, expect, test } from "bun:test";
import * as PgClient from "@effect/sql-pg/PgClient";
import { Data, Effect, Exit, Redacted, Struct } from "effect";
import { normalizePostgresConnectionUrl } from "@/db/postgres-connection-url";
import { coordinationMigrationStatements } from "@/e2e/coordination/coordination-migrations.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  leaseQuery,
  poolName as previewLeasePoolName,
  readPreviewLease,
} from "../../../.github/actions/workspace-backend-preview/branch-lease.mjs";
import {
  provisionPreviewLeaseReader,
  provisionWorkspaceE2ECoordination,
} from "./workspace-e2e-coordination-provision";

const postgresDatabase = await connectWorkspacePostgresTestDatabase();

const allocatorRole = "workspace_e2e_allocator";
const providerPermitRole = "workspace_e2e_provider_permit";
const previewLeaseReaderRole = "workspace_e2e_lease_reader";

class DisposableTransactionRollback extends Data.TaggedError(
  "DisposableTransactionRollback"
) {}

class RoleProbeRollback extends Data.TaggedError("RoleProbeRollback") {}

const createLoginRole = (sql: PgClient.PgClient, role: string) =>
  sql.unsafe(`
    do $$
    begin
      if not exists (select 1 from pg_roles where rolname = '${role}') then
        create role ${role} login;
      end if;
    end
    $$
  `);

/**
 * Prepares a coordination database the way `e2e:coordination:provision` finds
 * it: both roles exist, the coordination migrations are applied, and stale
 * grants from an earlier provisioning are present.
 */
const prepareCoordinationDatabase = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient;
  yield* createLoginRole(sql, allocatorRole);
  yield* createLoginRole(sql, providerPermitRole);
  const statements = yield* Effect.promise(coordinationMigrationStatements);
  for (const statement of statements) {
    yield* sql.unsafe(statement);
  }
  yield* sql`grant usage on schema workspace_e2e_coordination to public`;
  yield* sql`grant all on all tables in schema workspace_e2e_coordination to ${sql(allocatorRole)}`;
  yield* sql`grant all on all sequences in schema workspace_e2e_coordination to ${sql(allocatorRole)}`;
  yield* sql.unsafe(`
    do $$
    begin
      execute format('grant create on database %I to ${providerPermitRole}', current_database());
    end
    $$
  `);
  yield* sql`grant usage on schema workspace_e2e_coordination to ${sql(providerPermitRole)}`;
  yield* sql`grant select on all tables in schema workspace_e2e_coordination to ${sql(providerPermitRole)}`;
  yield* sql`grant usage, select on all sequences in schema workspace_e2e_coordination to ${sql(providerPermitRole)}`;
});

/**
 * Runs the effect inside one transaction that is always rolled back, so the
 * coordination schema and the cluster-wide roles never outlive the test.
 */
const inDisposableTransaction = <A, E>(
  effect: Effect.Effect<A, E, PgClient.PgClient>
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;
    let outcome: Exit.Exit<A, E> | undefined;
    yield* sql
      .withTransaction(
        Effect.exit(effect).pipe(
          Effect.flatMap((exit) => {
            outcome = exit;
            return Effect.fail(new DisposableTransactionRollback());
          })
        )
      )
      .pipe(
        Effect.catchTag("DisposableTransactionRollback", () => Effect.void)
      );
    if (!outcome) throw new Error("The disposable transaction did not run.");
    return outcome;
  });

/**
 * Runs one statement as the role inside a savepoint that is always rolled
 * back, and reports whether Postgres allowed it.
 */
const roleMayRun = (role: string, statement: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`set local role ${sql(role)}`;
          yield* sql.unsafe(statement);
          return yield* new RoleProbeRollback();
        })
      )
      .pipe(
        Effect.catchTag("RoleProbeRollback", () => Effect.succeed(true)),
        Effect.catchReason("SqlError", "AuthorizationError", () =>
          Effect.succeed(false)
        )
      );
  });

const runAgainstTestDatabase = <A, E>(
  effect: Effect.Effect<A, E, PgClient.PgClient>
) =>
  Effect.runPromise(
    inDisposableTransaction(effect).pipe(
      Effect.provide(
        PgClient.layer({
          applicationName: "workspace-e2e-coordination-provision-test",
          maxConnections: 1,
          url: Redacted.make(
            normalizePostgresConnectionUrl(
              process.env.WORKSPACE_TEST_DATABASE_URL ?? ""
            )
          ),
        })
      )
    )
  );

const roleProbes = {
  allocatorLocksPool: [
    allocatorRole,
    "select name from workspace_e2e_coordination.allocation_pools where name = 'dotypos-sandbox' for update",
  ],
  allocatorUpdatesPool: [
    allocatorRole,
    "update workspace_e2e_coordination.allocation_pools set shard_count = shard_count where name = 'dotypos-sandbox'",
  ],
  allocatorInsertsPool: [
    allocatorRole,
    "insert into workspace_e2e_coordination.allocation_pools (name, shard_count) values ('synthetic-pool', 3)",
  ],
  allocatorDeletesPool: [
    allocatorRole,
    "delete from workspace_e2e_coordination.allocation_pools",
  ],
  allocatorManagesRequests: [
    allocatorRole,
    `with requested as (
       insert into workspace_e2e_coordination.allocation_requests
         (pool_name, repository, run_id, run_attempt, preferred_shard)
       values ('dotypos-sandbox', 'synthetic/repository', 1, 1, 1)
       returning run_id
     )
     update workspace_e2e_coordination.allocation_requests
        set last_observed_at = now()
      where run_id in (select run_id from requested)`,
  ],
  allocatorDeletesRequests: [
    allocatorRole,
    "delete from workspace_e2e_coordination.allocation_requests",
  ],
  allocatorReadsQueueSequence: [
    allocatorRole,
    "select last_value from workspace_e2e_coordination.allocation_requests_queue_position_seq",
  ],
  allocatorResetsQueueSequence: [
    allocatorRole,
    "select setval('workspace_e2e_coordination.allocation_requests_queue_position_seq', 1)",
  ],
  providerPermitResolvesSchemaObjects: [
    providerPermitRole,
    "select 'workspace_e2e_coordination.allocation_pools'::regclass",
  ],
  providerPermitCreatesSchemas: [
    providerPermitRole,
    "create schema synthetic_provider_permit_schema",
  ],
  providerPermitReadsPools: [
    providerPermitRole,
    "select name from workspace_e2e_coordination.allocation_pools",
  ],
  providerPermitReadsRequests: [
    providerPermitRole,
    "select run_id from workspace_e2e_coordination.allocation_requests",
  ],
  providerPermitReadsQueueSequence: [
    providerPermitRole,
    "select last_value from workspace_e2e_coordination.allocation_requests_queue_position_seq",
  ],
} as const satisfies Record<string, readonly [string, string]>;

type RoleProbe = keyof typeof roleProbes;

const previewLeaseReaderProbes = {
  readerLocksPoolForUpdate: [
    previewLeaseReaderRole,
    "select name from workspace_e2e_coordination.allocation_pools where name = 'dotypos-sandbox' for update",
  ],
  readerLocksPoolForNoKeyUpdate: [
    previewLeaseReaderRole,
    "select name from workspace_e2e_coordination.allocation_pools where name = 'dotypos-sandbox' for no key update",
  ],
  readerLocksRequestsForUpdate: [
    previewLeaseReaderRole,
    "select pool_name from workspace_e2e_coordination.allocation_requests for update",
  ],
  readerUpdatesPool: [
    previewLeaseReaderRole,
    "update workspace_e2e_coordination.allocation_pools set shard_count = shard_count where name = 'dotypos-sandbox'",
  ],
  readerInsertsPool: [
    previewLeaseReaderRole,
    "insert into workspace_e2e_coordination.allocation_pools (name, shard_count) values ('synthetic-pool', 3)",
  ],
  readerDeletesPool: [
    previewLeaseReaderRole,
    "delete from workspace_e2e_coordination.allocation_pools",
  ],
  readerTruncatesPool: [
    previewLeaseReaderRole,
    "truncate workspace_e2e_coordination.allocation_pools",
  ],
  readerInsertsRequest: [
    previewLeaseReaderRole,
    `insert into workspace_e2e_coordination.allocation_requests
       (pool_name, repository, run_id, run_attempt, preferred_shard)
     values ('dotypos-sandbox', 'Deskohub/deskohub-site', 2, 1, 1)`,
  ],
  readerUpdatesRequest: [
    previewLeaseReaderRole,
    "update workspace_e2e_coordination.allocation_requests set allocated_shard = 2",
  ],
  readerDeletesRequest: [
    previewLeaseReaderRole,
    "delete from workspace_e2e_coordination.allocation_requests",
  ],
  readerReadsPreferredShard: [
    previewLeaseReaderRole,
    "select preferred_shard from workspace_e2e_coordination.allocation_requests",
  ],
  readerReadsQueuePosition: [
    previewLeaseReaderRole,
    "select queue_position from workspace_e2e_coordination.allocation_requests",
  ],
  readerReadsRequestedAt: [
    previewLeaseReaderRole,
    "select requested_at from workspace_e2e_coordination.allocation_requests",
  ],
  readerReadsLastObservedAt: [
    previewLeaseReaderRole,
    "select last_observed_at from workspace_e2e_coordination.allocation_requests",
  ],
  readerSelectsAllRequestColumns: [
    previewLeaseReaderRole,
    "select * from workspace_e2e_coordination.allocation_requests",
  ],
  readerReadsPoolSystemColumn: [
    previewLeaseReaderRole,
    "select ctid from workspace_e2e_coordination.allocation_pools",
  ],
  readerReadsRequestSystemColumn: [
    previewLeaseReaderRole,
    "select ctid from workspace_e2e_coordination.allocation_requests",
  ],
  readerReadsQueueSequence: [
    previewLeaseReaderRole,
    "select last_value from workspace_e2e_coordination.allocation_requests_queue_position_seq",
  ],
  readerAdvancesQueueSequence: [
    previewLeaseReaderRole,
    "select nextval('workspace_e2e_coordination.allocation_requests_queue_position_seq')",
  ],
  readerResetsQueueSequence: [
    previewLeaseReaderRole,
    "select setval('workspace_e2e_coordination.allocation_requests_queue_position_seq', 1)",
  ],
  readerCreatesTableInCoordinationSchema: [
    previewLeaseReaderRole,
    "create table workspace_e2e_coordination.synthetic_reader_table (id integer)",
  ],
  readerCreatesSchemas: [
    previewLeaseReaderRole,
    "create schema synthetic_preview_lease_reader_schema",
  ],
} as const satisfies Record<string, readonly [string, string]>;

type PreviewLeaseReaderProbe = keyof typeof previewLeaseReaderProbes;

const readLeaseAsRole = (role: string, branch: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`set local role ${sql(role)}`;
        const services = yield* Effect.context<never>();
        return yield* Effect.promise(() =>
          readPreviewLease({
            branch,
            query: (statement, values) =>
              Effect.runPromiseWith(services)(
                sql.unsafe(statement, [...values])
              ).then((rows) => ({ rows: [...rows] })),
          })
        );
      })
    );
  });

const roleMayRunLeaseQuery = (role: string, branch: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`set local role ${sql(role)}`;
          yield* sql.unsafe(leaseQuery, [previewLeasePoolName, branch]);
          return yield* new RoleProbeRollback();
        })
      )
      .pipe(
        Effect.catchTag("RoleProbeRollback", () => Effect.succeed(true)),
        Effect.catchReason("SqlError", "AuthorizationError", () =>
          Effect.succeed(false)
        )
      );
  });

const readReaderGrantState = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient;
  const rows = yield* sql<{
    readonly hasDirectDatabaseConnect: boolean;
    readonly hasPoolNameSelect: boolean;
    readonly hasRequestPoolNameSelect: boolean;
    readonly hasSchemaUsage: boolean;
  }>`
    select
      exists (
        select 1
        from pg_database db
        join pg_roles reader on reader.rolname = ${previewLeaseReaderRole}
        cross join lateral aclexplode(coalesce(db.datacl, '{}'::aclitem[])) as acl
        where db.datname = current_database()
          and acl.grantee = reader.oid
          and acl.privilege_type = 'CONNECT'
      ) as "hasDirectDatabaseConnect",
      has_schema_privilege(${previewLeaseReaderRole}, 'workspace_e2e_coordination', 'USAGE') as "hasSchemaUsage",
      has_column_privilege(${previewLeaseReaderRole}, 'workspace_e2e_coordination.allocation_pools', 'name', 'SELECT') as "hasPoolNameSelect",
      has_column_privilege(${previewLeaseReaderRole}, 'workspace_e2e_coordination.allocation_requests', 'pool_name', 'SELECT') as "hasRequestPoolNameSelect"
  `;
  return rows[0];
});

const prepareProvisionedCoordinatorWithReader = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient;
  yield* prepareCoordinationDatabase;
  yield* provisionWorkspaceE2ECoordination;
  yield* createLoginRole(sql, previewLeaseReaderRole);
});

describe.skipIf(!postgresDatabase)(
  "Workspace E2E coordination provisioning against real Postgres",
  () => {
    test("leaves the allocator only pool row-locking and request access, and the provider permit no schema access when the lease reader is absent", async () => {
      const outcome = await runAgainstTestDatabase(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* prepareCoordinationDatabase;
          const readerBefore = yield* sql<{ readonly exists: boolean }>`
            select exists (
              select 1 from pg_roles where rolname = ${previewLeaseReaderRole}
            ) as "exists"
          `;
          yield* provisionWorkspaceE2ECoordination;
          const readerAfter = yield* sql<{ readonly exists: boolean }>`
            select exists (
              select 1 from pg_roles where rolname = ${previewLeaseReaderRole}
            ) as "exists"
          `;
          const allowed: Partial<Record<RoleProbe, boolean>> = {};
          for (const probe of Struct.keys(roleProbes)) {
            const [role, statement] = roleProbes[probe];
            allowed[probe] = yield* roleMayRun(role, statement);
          }
          // Table and sequence grants are checked directly as well: schema
          // access alone would otherwise mask a stale grant from reads.
          const providerPermitGrants = yield* sql<{
            readonly holdsObjectGrants: boolean;
          }>`
            select
              has_table_privilege(${providerPermitRole}, 'workspace_e2e_coordination.allocation_pools', 'select, insert, update, delete')
              or has_table_privilege(${providerPermitRole}, 'workspace_e2e_coordination.allocation_requests', 'select, insert, update, delete')
              or has_sequence_privilege(${providerPermitRole}, 'workspace_e2e_coordination.allocation_requests_queue_position_seq', 'usage, select')
              as "holdsObjectGrants"
          `;
          return {
            ...allowed,
            providerPermitHoldsObjectGrants:
              providerPermitGrants[0]?.holdsObjectGrants,
            readerExistedBefore: readerBefore[0]?.exists,
            readerExistsAfter: readerAfter[0]?.exists,
          };
        })
      );

      expect(Exit.isSuccess(outcome) ? outcome.value : outcome).toEqual({
        allocatorLocksPool: true,
        allocatorUpdatesPool: true,
        allocatorInsertsPool: false,
        allocatorDeletesPool: false,
        allocatorManagesRequests: true,
        allocatorDeletesRequests: true,
        allocatorReadsQueueSequence: true,
        allocatorResetsQueueSequence: false,
        providerPermitResolvesSchemaObjects: false,
        providerPermitCreatesSchemas: false,
        providerPermitReadsPools: false,
        providerPermitReadsRequests: false,
        providerPermitReadsQueueSequence: false,
        providerPermitHoldsObjectGrants: false,
        readerExistedBefore: false,
        readerExistsAfter: false,
      });
    });

    test("refuses a provider permit role that inherits another role", async () => {
      const outcome = await runAgainstTestDatabase(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* prepareCoordinationDatabase;
          yield* sql`grant ${sql(allocatorRole)} to ${sql(providerPermitRole)}`;
          return yield* provisionWorkspaceE2ECoordination;
        })
      );

      expect(Exit.isFailure(outcome)).toBe(true);
      expect(String(Exit.isFailure(outcome) ? outcome.cause : "")).toContain(
        "The provider permit role is not isolated."
      );
    });

    test("grants the preview lease reader only the leaseQuery columns while keeping writes, locks, sequences, permits, login settings and unrelated permissions intact", async () => {
      const outcome = await runAgainstTestDatabase(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* prepareProvisionedCoordinatorWithReader;
          yield* sql`create schema synthetic_unrelated`;
          yield* sql`create table synthetic_unrelated.notes (body text not null)`;
          yield* sql`grant usage on schema synthetic_unrelated to ${sql(previewLeaseReaderRole)}`;
          yield* sql`grant select on synthetic_unrelated.notes to ${sql(previewLeaseReaderRole)}`;
          // Stale direct grants on the target role inside the coordination
          // database and schema must converge down to the narrow column set.
          // Revoking PUBLIC CONNECT ensures the test verifies the direct
          // CONNECT grant on current_database() rather than PUBLIC's default.
          yield* sql.unsafe(`
            do $$
            begin
              execute format('revoke connect on database %I from public', current_database());
              execute format('grant create on database %I to ${previewLeaseReaderRole}', current_database());
            end
            $$
          `);
          const canConnectBefore = yield* sql<{
            readonly canConnect: boolean;
          }>`
            select has_database_privilege(
              ${previewLeaseReaderRole},
              current_database(),
              'CONNECT'
            ) as "canConnect"
          `;
          yield* sql`grant all on all tables in schema workspace_e2e_coordination to ${sql(previewLeaseReaderRole)}`;
          yield* sql`grant all on all sequences in schema workspace_e2e_coordination to ${sql(previewLeaseReaderRole)}`;

          yield* sql`
            insert into workspace_e2e_coordination.allocation_requests (
              pool_name,
              repository,
              run_id,
              run_attempt,
              preferred_shard,
              preview_branch,
              allocated_shard,
              acquired_at
            ) values
              ('dotypos-sandbox', 'Deskohub/deskohub-site', 9000000001, 1, 1, 'feat/synthetic-a', 1, now()),
              ('dotypos-sandbox', 'Deskohub/deskohub-site', 9000000002, 1, 2, 'feat/synthetic-b', null, null)
          `;

          const readLogin = sql<{
            readonly roleId: number;
            readonly connLimit: number;
            readonly validUntil: string | null;
          }>`
            select oid as "roleId", rolconnlimit as "connLimit", rolvaliduntil::text as "validUntil"
            from pg_roles where rolname = ${previewLeaseReaderRole}
          `;
          const before = yield* readLogin;

          yield* provisionPreviewLeaseReader;
          // Re-running provisioning is idempotent.
          yield* provisionPreviewLeaseReader;

          const after = yield* readLogin;

          const heldLease = yield* readLeaseAsRole(
            previewLeaseReaderRole,
            "feat/synthetic-a"
          );
          const waitingLease = yield* readLeaseAsRole(
            previewLeaseReaderRole,
            "feat/synthetic-b"
          );

          const readerAllowed: Partial<
            Record<PreviewLeaseReaderProbe, boolean>
          > = {};
          for (const probe of Struct.keys(previewLeaseReaderProbes)) {
            const [role, statement] = previewLeaseReaderProbes[probe];
            readerAllowed[probe] = yield* roleMayRun(role, statement);
          }

          const existingAllowed: Partial<Record<RoleProbe, boolean>> = {};
          for (const probe of Struct.keys(roleProbes)) {
            const [role, statement] = roleProbes[probe];
            existingAllowed[probe] = yield* roleMayRun(role, statement);
          }

          const unrelatedAllowed = yield* roleMayRun(
            previewLeaseReaderRole,
            "select body from synthetic_unrelated.notes"
          );
          const databasePrivileges = yield* sql<{
            readonly canConnect: boolean;
            readonly canConnectWithGrantOption: boolean;
            readonly canCreate: boolean;
          }>`
            select
              has_database_privilege(${previewLeaseReaderRole}, current_database(), 'CONNECT') as "canConnect",
              has_database_privilege(${previewLeaseReaderRole}, current_database(), 'CONNECT WITH GRANT OPTION') as "canConnectWithGrantOption",
              has_database_privilege(${previewLeaseReaderRole}, current_database(), 'CREATE') as "canCreate"
          `;

          const providerPermitGrants = yield* sql<{
            readonly holdsObjectGrants: boolean;
          }>`
            select
              has_table_privilege(${providerPermitRole}, 'workspace_e2e_coordination.allocation_pools', 'select, insert, update, delete')
              or has_table_privilege(${providerPermitRole}, 'workspace_e2e_coordination.allocation_requests', 'select, insert, update, delete')
              or has_sequence_privilege(${providerPermitRole}, 'workspace_e2e_coordination.allocation_requests_queue_position_seq', 'usage, select')
              as "holdsObjectGrants"
          `;

          return {
            canConnectBefore: canConnectBefore[0]?.canConnect,
            sameLogin:
              before.length === 1 &&
              after.length === 1 &&
              before[0]?.roleId === after[0]?.roleId &&
              before[0]?.connLimit === after[0]?.connLimit &&
              before[0]?.validUntil === after[0]?.validUntil,
            databasePrivileges: databasePrivileges[0],
            existingAllowed,
            heldLease,
            providerPermitHoldsObjectGrants:
              providerPermitGrants[0]?.holdsObjectGrants,
            readerAllowed,
            unrelatedAllowed,
            waitingLease,
          };
        })
      );

      expect(Exit.isSuccess(outcome) ? outcome.value : outcome).toEqual({
        canConnectBefore: false,
        sameLogin: true,
        databasePrivileges: {
          canConnect: true,
          canConnectWithGrantOption: false,
          canCreate: false,
        },
        existingAllowed: {
          allocatorLocksPool: true,
          allocatorUpdatesPool: true,
          allocatorInsertsPool: false,
          allocatorDeletesPool: false,
          allocatorManagesRequests: true,
          allocatorDeletesRequests: true,
          allocatorReadsQueueSequence: true,
          allocatorResetsQueueSequence: false,
          providerPermitResolvesSchemaObjects: false,
          providerPermitCreatesSchemas: false,
          providerPermitReadsPools: false,
          providerPermitReadsRequests: false,
          providerPermitReadsQueueSequence: false,
        },
        heldLease: {
          preview_branch: "feat/synthetic-a",
          repository: "Deskohub/deskohub-site",
          run_attempt: "1",
          run_id: "9000000001",
        },
        providerPermitHoldsObjectGrants: false,
        readerAllowed: {
          readerLocksPoolForUpdate: false,
          readerLocksPoolForNoKeyUpdate: false,
          readerLocksRequestsForUpdate: false,
          readerUpdatesPool: false,
          readerInsertsPool: false,
          readerDeletesPool: false,
          readerTruncatesPool: false,
          readerInsertsRequest: false,
          readerUpdatesRequest: false,
          readerDeletesRequest: false,
          readerReadsPreferredShard: false,
          readerReadsQueuePosition: false,
          readerReadsRequestedAt: false,
          readerReadsLastObservedAt: false,
          readerSelectsAllRequestColumns: false,
          readerReadsPoolSystemColumn: false,
          readerReadsRequestSystemColumn: false,
          readerReadsQueueSequence: false,
          readerAdvancesQueueSequence: false,
          readerResetsQueueSequence: false,
          readerCreatesTableInCoordinationSchema: false,
          readerCreatesSchemas: false,
        },
        unrelatedAllowed: true,
        waitingLease: undefined,
      });
    });

    test("refuses and rolls back when the preview lease reader role is missing", async () => {
      const outcome = await runAgainstTestDatabase(
        Effect.gen(function* () {
          yield* prepareCoordinationDatabase;
          yield* provisionWorkspaceE2ECoordination;
          return yield* provisionPreviewLeaseReader;
        })
      );

      expect(Exit.isFailure(outcome)).toBe(true);
      expect(String(Exit.isFailure(outcome) ? outcome.cause : "")).toContain(
        "preview lease reader role"
      );
    });

    for (const [label, mutateRole] of [
      [
        "cannot log in",
        (sql: PgClient.PgClient) =>
          sql.unsafe(`alter role ${previewLeaseReaderRole} nologin`),
      ],
      [
        "can create databases",
        (sql: PgClient.PgClient) =>
          sql.unsafe(`alter role ${previewLeaseReaderRole} createdb`),
      ],
      [
        "can create roles",
        (sql: PgClient.PgClient) =>
          sql.unsafe(`alter role ${previewLeaseReaderRole} createrole`),
      ],
      [
        "can bypass row security",
        (sql: PgClient.PgClient) =>
          sql.unsafe(`alter role ${previewLeaseReaderRole} bypassrls`),
      ],
      [
        "has replication attribute",
        (sql: PgClient.PgClient) =>
          sql.unsafe(`alter role ${previewLeaseReaderRole} replication`),
      ],
      [
        "is a superuser",
        (sql: PgClient.PgClient) =>
          sql.unsafe(`alter role ${previewLeaseReaderRole} superuser`),
      ],
      [
        "inherits another role",
        (sql: PgClient.PgClient) =>
          sql`grant ${sql(allocatorRole)} to ${sql(previewLeaseReaderRole)}`,
      ],
      [
        "holds a non-inherited role membership",
        (sql: PgClient.PgClient) =>
          Effect.gen(function* () {
            yield* sql.unsafe("create role synthetic_reader_group nologin");
            yield* sql.unsafe(
              `grant synthetic_reader_group to ${previewLeaseReaderRole} with inherit false`
            );
          }),
      ],
      [
        "owns a coordination table",
        (sql: PgClient.PgClient) =>
          sql.unsafe(
            `alter table workspace_e2e_coordination.allocation_pools owner to ${previewLeaseReaderRole}`
          ),
      ],
      [
        "owns an unrelated schema",
        (sql: PgClient.PgClient) =>
          sql.unsafe(
            `create schema synthetic_owned_schema authorization ${previewLeaseReaderRole}`
          ),
      ],
    ] as const) {
      test(`refuses and rolls back when the preview lease reader ${label}`, async () => {
        const outcome = await runAgainstTestDatabase(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient;
            yield* prepareProvisionedCoordinatorWithReader;
            yield* mutateRole(sql);
            const provisionExit = yield* Effect.exit(
              provisionPreviewLeaseReader
            );
            const grantState = yield* readReaderGrantState;
            return {
              failed: Exit.isFailure(provisionExit),
              grantState,
              reason: Exit.isFailure(provisionExit)
                ? String(provisionExit.cause)
                : "",
            };
          })
        );

        expect(Exit.isSuccess(outcome) ? outcome.value : outcome).toMatchObject(
          {
            failed: true,
          }
        );
        if (Exit.isSuccess(outcome)) {
          expect(outcome.value.reason).toContain("preview lease reader role");
          if (
            label !== "is a superuser" &&
            label !== "inherits another role" &&
            label !== "owns a coordination table"
          ) {
            expect(outcome.value.grantState).toEqual({
              hasDirectDatabaseConnect: false,
              hasPoolNameSelect: false,
              hasRequestPoolNameSelect: false,
              hasSchemaUsage: false,
            });
          }
        }
      });
    }

    for (const [label, injectResidual, expectSchemaUsageAfterRollback] of [
      [
        "public holds schema usage",
        (sql: PgClient.PgClient) =>
          sql`grant usage on schema workspace_e2e_coordination to public`,
        true,
      ],
      [
        "public holds column select on an unrelated column",
        (sql: PgClient.PgClient) =>
          sql`grant select (preferred_shard) on workspace_e2e_coordination.allocation_requests to public`,
        false,
      ],
      [
        "public holds column select on an allowed column",
        (sql: PgClient.PgClient) =>
          sql`grant select (name) on workspace_e2e_coordination.allocation_pools to public`,
        false,
      ],
      [
        "public holds table-level select on allocation_pools",
        (sql: PgClient.PgClient) =>
          sql`grant select on workspace_e2e_coordination.allocation_pools to public`,
        false,
      ],
      [
        "public holds sequence usage",
        (sql: PgClient.PgClient) =>
          sql`grant usage on sequence workspace_e2e_coordination.allocation_requests_queue_position_seq to public`,
        false,
      ],
      [
        "a coordination schema routine is executable by public",
        (sql: PgClient.PgClient) =>
          sql.unsafe(
            "create function workspace_e2e_coordination.synthetic_fn() returns integer language sql as $$ select 1 $$"
          ),
        false,
      ],
      [
        "public can create schemas in the coordination database",
        (sql: PgClient.PgClient) =>
          sql.unsafe(`
            do $$
            begin
              execute format('grant create on database %I to public', current_database());
            end
            $$
          `),
        false,
      ],
      [
        "new tables would automatically grant public reads in the coordinator",
        (sql: PgClient.PgClient) =>
          sql`alter default privileges grant select on tables to public`,
        false,
      ],
      [
        "default privileges exist for the reader in the coordination schema",
        (sql: PgClient.PgClient) =>
          sql.unsafe(
            `alter default privileges in schema workspace_e2e_coordination grant select on tables to ${previewLeaseReaderRole}`
          ),
        false,
      ],
    ] as const) {
      test(`refuses and rolls back grants when ${label}`, async () => {
        const outcome = await runAgainstTestDatabase(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient;
            yield* prepareProvisionedCoordinatorWithReader;
            yield* injectResidual(sql);
            const provisionExit = yield* Effect.exit(
              provisionPreviewLeaseReader
            );
            const grantState = yield* readReaderGrantState;
            const leaseQueryAllowed = yield* roleMayRunLeaseQuery(
              previewLeaseReaderRole,
              "feat/synthetic-a"
            );
            const publicStillHasSchemaUsage = yield* sql<{
              readonly hasUsage: boolean;
            }>`
              select has_schema_privilege('public', 'workspace_e2e_coordination', 'USAGE') as "hasUsage"
            `;
            return {
              failed: Exit.isFailure(provisionExit),
              grantState,
              leaseQueryAllowed,
              publicStillHasSchemaUsage: publicStillHasSchemaUsage[0]?.hasUsage,
              reason: Exit.isFailure(provisionExit)
                ? String(provisionExit.cause)
                : "",
            };
          })
        );

        expect(Exit.isSuccess(outcome) ? outcome.value : outcome).toEqual({
          failed: true,
          grantState: {
            hasDirectDatabaseConnect: false,
            hasPoolNameSelect:
              label === "public holds table-level select on allocation_pools" ||
              label === "public holds column select on an allowed column",
            hasRequestPoolNameSelect: false,
            hasSchemaUsage: expectSchemaUsageAfterRollback,
          },
          leaseQueryAllowed: false,
          publicStillHasSchemaUsage: expectSchemaUsageAfterRollback,
          reason: expect.stringContaining("preview lease reader"),
        });
      });
    }

    test("refuses when the coordination schema is not provisioned", async () => {
      const outcome = await runAgainstTestDatabase(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* createLoginRole(sql, previewLeaseReaderRole);
          return yield* provisionPreviewLeaseReader;
        })
      );

      expect(Exit.isFailure(outcome)).toBe(true);
      expect(String(Exit.isFailure(outcome) ? outcome.cause : "")).toContain(
        "Coordination provisioning failed at:"
      );
    });
  }
);
