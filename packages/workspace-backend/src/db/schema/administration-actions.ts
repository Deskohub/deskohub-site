import type {
  AdministrationAssistantConnectionIdType,
  AdministrationOperationReference,
  CliSessionIdType,
} from "@deskohub/workspace-admin-api";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  type AdministrationActionOutcome,
  administrationActionOutcomes,
} from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import { sql } from "drizzle-orm";
import { check, pgTable, text } from "drizzle-orm/pg-core";
import { instant } from "../instant";
import { sensitiveText } from "../sensitive-text";
import { postgresUuidV7 } from "../uuid-v7";
import { administratorAssistantConnections } from "./administrator-assistant-connections";
import { authUser } from "./auth";
import { cliSessions } from "./cli-authentication";
import { quotedSqlList } from "./sql-list";

/**
 * One administration request that could change state: the operation, the
 * record it changed, who called it, through which channel, and how it
 * ended. It stores no other request input or output. A row stays when its
 * channel is revoked.
 */
export const administrationActions = pgTable(
  "administration_actions",
  {
    id: text("id").primaryKey().default(postgresUuidV7),
    operation: text("operation")
      .notNull()
      .$type<AdministrationOperationReference>(),
    /**
     * The changed record's ID, whose kind the operation tells. Null when the
     * request named none, changed several, or ended before creating one, and
     * for rows from before the column.
     */
    changedRecordId: text("changed_record_id"),
    outcome: text("outcome").notNull().$type<AdministrationActionOutcome>(),
    /** The declared error's tag, for a `failed` outcome. */
    failure: text("failure"),
    actorAccountId: text("actor_account_id")
      .$type<CustomerAccountId>()
      .references(() => authUser.id, { onDelete: "set null" }),
    /** The account's login email when it acted. */
    actorAccountEmail: sensitiveText("actor_account_email").notNull(),
    cliSessionId: text("cli_session_id")
      .$type<CliSessionIdType>()
      .references(() => cliSessions.id),
    assistantConnectionId: text("assistant_connection_id")
      .$type<AdministrationAssistantConnectionIdType>()
      .references(() => administratorAssistantConnections.id),
    startedAt: instant("started_at").notNull().default(sql`now()`),
    finishedAt: instant("finished_at"),
  },
  (t) => [
    check(
      "administration_actions_operation_check",
      sql`btrim(${t.operation}) <> ''`
    ),
    check(
      "administration_actions_outcome_check",
      sql`${t.outcome} in (${quotedSqlList(administrationActionOutcomes)})`
    ),
    check(
      "administration_actions_failure_check",
      sql`(${t.outcome} = 'failed') = (${t.failure} is not null)`
    ),
    check(
      "administration_actions_finished_check",
      sql`(${t.outcome} = 'started') = (${t.finishedAt} is null)
        and (${t.finishedAt} is null or ${t.finishedAt} >= ${t.startedAt})`
    ),
    check(
      "administration_actions_email_check",
      sql`btrim(${t.actorAccountEmail}) <> ''`
    ),
    // Browser actions have neither a CLI session nor an assistant connection.
    check(
      "administration_actions_channel_check",
      sql`num_nonnulls(${t.cliSessionId}, ${t.assistantConnectionId}) <= 1`
    ),
  ]
);
