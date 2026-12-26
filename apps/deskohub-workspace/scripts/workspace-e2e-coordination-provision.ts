import { NodeRuntime } from "@effect/platform-node";
import * as PgClient from "@effect/sql-pg/PgClient";
import { Data, Effect, Redacted, Schema } from "effect";
import { normalizePostgresConnectionUrl } from "../db/postgres-connection-url";

const allocatorRoleName = "workspace_e2e_allocator";
const providerPermitRoleName = "workspace_e2e_provider_permit";
const previewLeaseReaderRoleName = "workspace_e2e_lease_reader";

const expectedPreviewLeaseReaderColumns = [
  "allocation_pools.name",
  "allocation_pools.shard_count",
  "allocation_requests.acquired_at",
  "allocation_requests.allocated_shard",
  "allocation_requests.pool_name",
  "allocation_requests.preview_branch",
  "allocation_requests.repository",
  "allocation_requests.run_attempt",
  "allocation_requests.run_id",
] as const;

const Environment = Schema.Struct({
  WORKSPACE_E2E_COORDINATOR_ADMIN_DATABASE_URL: Schema.NonEmptyString,
});

interface CurrentDatabaseRow {
  readonly databaseName: string;
}

interface RoleSecurityRow {
  readonly canBypassRowSecurity: boolean;
  readonly canCreateDatabase: boolean;
  readonly canCreateRole: boolean;
  readonly canLogin: boolean;
  readonly hasMemberships: boolean;
  readonly isReplicationRole: boolean;
  readonly isSuperuser: boolean;
}

interface PreviewLeaseReaderSecurityRow extends RoleSecurityRow {
  readonly ownsObjects: boolean;
}

class CoordinationProvisioningError extends Data.TaggedError(
  "CoordinationProvisioningError"
)<{
  readonly cause?: unknown;
  readonly message: string;
}> {}

const identifyCurrentDatabase = Effect.fn("identifyCurrentDatabase")(function* (
  sql: PgClient.PgClient
) {
  const currentDatabases = yield* sql<CurrentDatabaseRow>`
      select current_database() as "databaseName"
    `;
  const currentDatabase = currentDatabases[0];
  if (!currentDatabase) {
    return yield* new CoordinationProvisioningError({
      message: "Could not identify the Workspace E2E coordination database.",
    });
  }
  return currentDatabase.databaseName;
});

const isIsolatedOrdinaryLoginRole = (role: RoleSecurityRow | undefined) =>
  Boolean(
    role?.canLogin &&
      !role.canBypassRowSecurity &&
      !role.canCreateDatabase &&
      !role.canCreateRole &&
      !role.hasMemberships &&
      !role.isReplicationRole &&
      !role.isSuperuser
  );

export const provisionWorkspaceE2ECoordination = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient;
  const allocatorRole = sql(allocatorRoleName);
  const providerPermitRole = sql(providerPermitRoleName);
  const database = sql(yield* identifyCurrentDatabase(sql));

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* provisionStep(
        "seed allocation pool",
        sql`
            insert into workspace_e2e_coordination.allocation_pools (
              name,
              shard_count
            ) values ('dotypos-sandbox', 3)
            on conflict (name)
            do update set shard_count = excluded.shard_count
          `
      );
      yield* provisionStep(
        "revoke public schema access",
        sql`revoke all on schema workspace_e2e_coordination from public`
      );
      yield* provisionStep(
        "reset allocator table grants",
        sql`revoke all on all tables in schema workspace_e2e_coordination from ${allocatorRole}`
      );
      yield* provisionStep(
        "reset allocator sequence grants",
        sql`revoke all on all sequences in schema workspace_e2e_coordination from ${allocatorRole}`
      );
      yield* provisionStep(
        "grant database connect",
        sql`grant connect on database ${database} to ${allocatorRole}`
      );
      yield* provisionStep(
        "grant schema usage",
        sql`grant usage on schema workspace_e2e_coordination to ${allocatorRole}`
      );
      yield* provisionStep(
        "grant pool read and row-lock access",
        sql`grant select, update on workspace_e2e_coordination.allocation_pools to ${allocatorRole}`
      );
      yield* provisionStep(
        "grant allocation request access",
        sql`grant select, insert, update, delete on workspace_e2e_coordination.allocation_requests to ${allocatorRole}`
      );
      yield* provisionStep(
        "grant allocation sequence access",
        sql`grant usage, select on sequence workspace_e2e_coordination.allocation_requests_queue_position_seq to ${allocatorRole}`
      );
      yield* provisionStep(
        "reset provider permit database grants",
        sql`revoke all privileges on database ${database} from ${providerPermitRole}`
      );
      yield* provisionStep(
        "reset provider permit schema grants",
        sql`revoke all on schema workspace_e2e_coordination from ${providerPermitRole}`
      );
      yield* provisionStep(
        "reset provider permit table grants",
        sql`revoke all on all tables in schema workspace_e2e_coordination from ${providerPermitRole}`
      );
      yield* provisionStep(
        "reset provider permit sequence grants",
        sql`revoke all on all sequences in schema workspace_e2e_coordination from ${providerPermitRole}`
      );
      yield* provisionStep(
        "grant provider permit database connect",
        sql`grant connect on database ${database} to ${providerPermitRole}`
      );
      const providerPermitRoles = yield* provisionStep(
        "verify provider permit role isolation",
        sql<RoleSecurityRow>`
              select
                role.rolbypassrls as "canBypassRowSecurity",
                role.rolcreatedb as "canCreateDatabase",
                role.rolcreaterole as "canCreateRole",
                role.rolcanlogin as "canLogin",
                exists (
                  select 1
                  from pg_auth_members membership
                  where membership.member = role.oid
                ) as "hasMemberships",
                role.rolreplication as "isReplicationRole",
                role.rolsuper as "isSuperuser"
              from pg_roles role
              where role.rolname = ${providerPermitRoleName}
            `
      );
      if (
        providerPermitRoles.length !== 1 ||
        !isIsolatedOrdinaryLoginRole(providerPermitRoles[0])
      ) {
        return yield* new CoordinationProvisioningError({
          message: "The provider permit role is not isolated.",
        });
      }
    })
  );
});

// Compare the ACLs with the actual permissions seen by the reader. A direct
// CONNECT grant must survive revoking PUBLIC CONNECT. PostgreSQL databases
// normally allow temporary tables via PUBLIC, which this setup leaves alone.
const checkReaderGrants = (sql: PgClient.PgClient) =>
  provisionStep(
    "verify preview lease reader effective permissions",
    sql<{
      readonly canConnect: boolean;
      readonly databaseScoped: boolean;
      readonly schemaScoped: boolean;
      readonly relationsScoped: boolean;
      readonly defaultsScoped: boolean;
      readonly readableColumns: readonly string[];
    }>`
      with reader as (
        select role.oid as role_id, ns.oid as schema_id, db.oid as db_id, db.datacl
        from pg_roles role, pg_namespace ns, pg_database db
        where role.rolname = ${previewLeaseReaderRoleName}
          and ns.nspname = 'workspace_e2e_coordination'
          and db.datname = current_database()
      ), db_grants as (
        select privilege_type, is_grantable
        from reader, lateral aclexplode(datacl) acl
        where acl.grantee = role_id
      ), relations as (
        select c.oid, c.relname, c.relkind, c.relacl
        from pg_class c join reader on c.relnamespace = schema_id
        where c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
      ), columns as (
        select r.oid, r.relname, a.attnum, a.attname
        from relations r join pg_attribute a on a.attrelid = r.oid
        where r.relkind <> 'S' and a.attnum > 0 and not a.attisdropped
      )
      select
        has_database_privilege(role_id, db_id, 'CONNECT')
          and exists (select from db_grants where privilege_type = 'CONNECT')
          as "canConnect",
        not has_database_privilege(role_id, db_id, 'CREATE, CONNECT WITH GRANT OPTION')
          and not exists (
            select from db_grants where privilege_type <> 'CONNECT' or is_grantable
          ) as "databaseScoped",
        has_schema_privilege(role_id, schema_id, 'USAGE')
          and not has_schema_privilege(role_id, schema_id, 'CREATE, USAGE WITH GRANT OPTION')
          and not has_schema_privilege('public', schema_id, 'USAGE, CREATE')
          as "schemaScoped",
        -- The login has no memberships or ownership. Neither it nor PUBLIC
        -- may hold a whole-table grant, even on a table used by the query.
        not exists (
          select from relations r, lateral aclexplode(r.relacl) acl
          where acl.grantee in (0, role_id)
        ) and not exists (
          select from columns c
          where has_column_privilege(role_id, c.oid, c.attnum, 'SELECT WITH GRANT OPTION, INSERT, UPDATE, REFERENCES')
             or has_column_privilege('public', c.oid, c.attnum, 'SELECT, INSERT, UPDATE, REFERENCES')
        ) and not exists (
          select from relations r
          -- PostgreSQL may reorder AND clauses. Only a sequence can be
          -- passed to has_sequence_privilege.
          where case when r.relkind = 'S' then
            has_sequence_privilege(role_id, r.oid, 'USAGE, SELECT, UPDATE')
          else false end
        ) and not exists (
          select from pg_proc p where p.pronamespace = schema_id
            and has_function_privilege(role_id, p.oid, 'EXECUTE')
        ) as "relationsScoped",
        not exists (
          select from pg_default_acl d, lateral aclexplode(d.defaclacl) acl
          where d.defaclnamespace in (0, schema_id)
            and (acl.grantee = role_id or (
              acl.grantee = 0 and (d.defaclnamespace = schema_id or d.defaclobjtype in ('r', 'S'))
            ))
        ) as "defaultsScoped",
        array(
          select c.relname || '.' || c.attname from columns c
          where has_column_privilege(role_id, c.oid, c.attnum, 'SELECT')
          order by c.relname collate "C", c.attname collate "C"
        ) as "readableColumns"
      from reader
    `
  );

/**
 * Grants the pre-existing dedicated `workspace_e2e_lease_reader` role the
 * exact read-only contract required by `leaseQuery` on an already provisioned
 * coordination database, inside one transaction, and fails closed if the role
 * is ineligible or retains any residual authority in `workspace_e2e_coordination`.
 */
export const provisionPreviewLeaseReader = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient;
  const readerRole = sql(previewLeaseReaderRoleName);

  yield* sql.withTransaction(
    Effect.gen(function* () {
      const database = sql(yield* identifyCurrentDatabase(sql));

      const readerRoles = yield* provisionStep(
        "verify preview lease reader role eligibility",
        sql<PreviewLeaseReaderSecurityRow>`
          select
            role.rolbypassrls as "canBypassRowSecurity",
            role.rolcreatedb as "canCreateDatabase",
            role.rolcreaterole as "canCreateRole",
            role.rolcanlogin as "canLogin",
            exists (
              select 1
              from pg_auth_members membership
              where membership.member = role.oid
            ) as "hasMemberships",
            role.rolreplication as "isReplicationRole",
            role.rolsuper as "isSuperuser",
            (
              exists (
                select 1
                from pg_shdepend dependency
                where dependency.refclassid = 'pg_authid'::regclass
                  and dependency.refobjid = role.oid
                  and dependency.deptype = 'o'
              )
              or exists (select 1 from pg_database db where db.datdba = role.oid)
              or exists (select 1 from pg_namespace ns where ns.nspowner = role.oid)
              or exists (select 1 from pg_class cls where cls.relowner = role.oid)
              or exists (select 1 from pg_proc proc where proc.proowner = role.oid)
              or exists (select 1 from pg_type typ where typ.typowner = role.oid)
            ) as "ownsObjects"
          from pg_roles role
          where role.rolname = ${previewLeaseReaderRoleName}
        `
      );
      const readerSecurity = readerRoles[0];
      if (readerRoles.length !== 1 || !readerSecurity) {
        return yield* new CoordinationProvisioningError({
          message: "The preview lease reader role does not exist.",
        });
      }
      if (
        !isIsolatedOrdinaryLoginRole(readerSecurity) ||
        readerSecurity.ownsObjects
      ) {
        return yield* new CoordinationProvisioningError({
          message:
            "The preview lease reader role is not eligible (must be an isolated ordinary login role without object ownership).",
        });
      }

      yield* provisionStep(
        "reset preview lease reader database grants",
        sql`revoke all privileges on database ${database} from ${readerRole}`
      );
      yield* provisionStep(
        "reset preview lease reader schema grants",
        sql`revoke all on schema workspace_e2e_coordination from ${readerRole}`
      );
      yield* provisionStep(
        "reset preview lease reader table grants",
        sql`revoke all on all tables in schema workspace_e2e_coordination from ${readerRole}`
      );
      yield* provisionStep(
        "reset preview lease reader sequence grants",
        sql`revoke all on all sequences in schema workspace_e2e_coordination from ${readerRole}`
      );
      yield* provisionStep(
        "reset preview lease reader routine grants",
        sql`revoke all on all routines in schema workspace_e2e_coordination from ${readerRole}`
      );

      yield* provisionStep(
        "grant preview lease reader database connect",
        sql`grant connect on database ${database} to ${readerRole}`
      );
      yield* provisionStep(
        "grant preview lease reader schema usage",
        sql`grant usage on schema workspace_e2e_coordination to ${readerRole}`
      );
      yield* provisionStep(
        "grant preview lease reader pool column select",
        sql`
          grant select (name, shard_count)
          on workspace_e2e_coordination.allocation_pools
          to ${readerRole}
        `
      );
      yield* provisionStep(
        "grant preview lease reader request column select",
        sql`
          grant select (
            pool_name,
            repository,
            run_id,
            run_attempt,
            preview_branch,
            allocated_shard,
            acquired_at
          )
          on workspace_e2e_coordination.allocation_requests
          to ${readerRole}
        `
      );

      const [verified] = yield* checkReaderGrants(sql);
      if (
        !verified?.canConnect ||
        !verified.databaseScoped ||
        !verified.schemaScoped ||
        !verified.relationsScoped ||
        !verified.defaultsScoped ||
        verified.readableColumns.length !==
          expectedPreviewLeaseReaderColumns.length ||
        !expectedPreviewLeaseReaderColumns.every(
          (column, index) => verified.readableColumns[index] === column
        )
      ) {
        return yield* new CoordinationProvisioningError({
          message:
            "The preview lease reader effective permissions do not match the narrow coordination schema contract.",
        });
      }
    })
  );
});

const program = Schema.decodeUnknownEffect(Environment)(process.env).pipe(
  Effect.flatMap((environment) =>
    provisionWorkspaceE2ECoordination.pipe(
      Effect.provide(
        PgClient.layer({
          applicationName: "workspace-e2e-coordination-provision",
          connectTimeout: "10 seconds",
          maxConnections: 1,
          url: Redacted.make(
            normalizePostgresConnectionUrl(
              environment.WORKSPACE_E2E_COORDINATOR_ADMIN_DATABASE_URL
            )
          ),
        })
      )
    )
  ),
  Effect.tapError((error) =>
    Effect.logError(
      error instanceof Error
        ? error.message
        : "Workspace E2E coordination provisioning failed."
    )
  )
);

if (import.meta.main) {
  NodeRuntime.runMain(program, { disableErrorReporting: true });
}

const provisionStep = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError(
      (cause) =>
        new CoordinationProvisioningError({
          cause,
          message: `Coordination provisioning failed at: ${name}`,
        })
    )
  );
