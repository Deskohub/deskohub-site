import { describe, expect, test } from "bun:test";
import {
  containsWordRun,
  schemaColumns,
  schemaTables,
} from "./schema-columns.test-utils";

// Column-name word sequences that indicate customer contact data, billing
// identity, or raw provider payloads. A fragment matches a whole run of words,
// so "name" also covers "customer_name" and "company_name".
const forbiddenColumnFragments = [
  "name",
  "email",
  "phone",
  "customer_info",
  "message_json",
  "raw_payload",
  "raw_body",
  "provider_payload",
  "billing_address",
  "company_id",
  "postal_code",
  "vat_id",
].map((fragment) => fragment.split("_"));

const allowedColumns = new Map([
  // Reusable email/version identities and value-definition keys are not customer contact data.
  [
    "public.email_campaign_automation_versions.email_id",
    "reusable email identity",
  ],
  [
    "public.email_campaign_automation_versions.frozen_email_version_id",
    "published email version identity",
  ],
  [
    "public.email_campaign_sends.frozen_email_version_id",
    "published email version identity",
  ],
  ["public.email_campaigns.email_id", "reusable email identity"],
  [
    "public.email_preparations.email_version_id",
    "published email version identity",
  ],
  ["public.email_versions.email_id", "reusable email identity"],
  [
    "public.email_discount_issuances.value_name",
    "named recipient value definition key",
  ],
  [
    "public.email_value_snapshots.value_name",
    "named recipient value definition key",
  ],
  [
    "public.email_preparations.outcome_value_name",
    "named recipient value definition key",
  ],
  [
    "public.email_preparations.unavailable_value_name",
    "named recipient value definition key",
  ],
  [
    "public.workspace_reservations.cancellation_email_sent_at",
    "when the cancellation email was sent, not an address",
  ],
  [
    "public.workspace_reservations.fulfillment_email_failed",
    "whether the confirmation email failed, not an address",
  ],
  // The withdrawal settlement clears the confirmed name once both emails are accepted.
  [
    "public.contract_withdrawals.statement_name",
    "confirmed withdrawal name while either settlement email is pending",
  ],
  // An office invitee's address, kept only encrypted and as a keyed digest
  // until the retention purge; see the checkout skill's lifecycle reference.
  [
    "public.reservation_invitees.encrypted_email",
    "pgcrypto-encrypted invitee address",
  ],
  [
    "public.reservation_invitees.email_lookup_key",
    "keyed HMAC digest of an invitee address",
  ],
  // Better Auth owns the login email; AGENTS.md permits it in the auth schema.
  ["auth.user.email", "Better Auth login email"],
  ["auth.user.email_verified", "Better Auth login email verification flag"],
  // Better Auth requires the column, but the auth server rejects profile
  // names; the customer profile lives in Dotypos.
  ["auth.user.name", "Better Auth required column, kept empty"],
  // The passkey plugin's credential label: the authenticator's provider
  // name, or the label a customer gives their passkey to tell it apart.
  // Preview branches may inherit it under the Better Auth exception in the
  // root AGENTS.md preview-PII rule.
  [
    "auth.passkey.name",
    "Better Auth passkey label, covered by the preview-PII exception",
  ],
  // The display name an AI agent's provider publishes in its Client ID
  // Metadata Document, such as "Claude"; not customer data.
  ["auth.oauth_client.name", "published AI agent client name"],
  // The label of the customer MCP server as an OAuth protected resource.
  ["auth.oauth_resource.name", "OAuth protected resource label"],
  // An email delivery identifier, explicitly allowed by the No-PII policy.
  [
    "public.workspace_reservations.active_customer_email_delivery_id",
    "customer email delivery ID",
  ],
  // The en-US/cs-CZ locale retained for one customer email generation.
  [
    "public.workspace_reservations.active_customer_email_delivery_locale",
    "customer email delivery locale",
  ],
  [
    "public.workspace_reservations.active_customer_email_delivery_open_space_tables",
    "Open Space table labels retained for email delivery retries",
  ],
  [
    "public.pass_purchases.renewed_desk_name",
    "desk label retained for the renewal receipt's retries",
  ],
  // An administrator's login email recorded as provenance on what they did,
  // so it stays readable after the account is deleted.
  [
    "public.cli_sessions.approved_by_account_email",
    "administrator login-email snapshot",
  ],
  [
    "public.cli_authentication_requests.approved_by_account_email",
    "administrator login-email snapshot",
  ],
  [
    "public.invoice_archives.actor_account_email",
    "administrator login-email snapshot",
  ],
  [
    "public.invoice_cancellations.actor_account_email",
    "administrator login-email snapshot",
  ],
  [
    "public.invoice_payments.actor_account_email",
    "administrator login-email snapshot",
  ],
  [
    "public.manual_invoice_actors.actor_account_email",
    "administrator login-email snapshot",
  ],
  [
    "public.standalone_access_code_attempt_events.actor_account_email",
    "administrator login-email snapshot",
  ],
  [
    "public.administrator_assistant_connections.approved_by_account_email",
    "administrator login-email snapshot",
  ],
  [
    "public.administration_actions.actor_account_email",
    "administrator login-email snapshot",
  ],
  [
    "public.pass_administration_changes.actor_account_email",
    "administrator login-email snapshot",
  ],
  [
    "public.invoice_partial_credits.actor_account_email",
    "administrator login-email snapshot",
  ],
  // Operator-side labels, not customer data.
  ["public.cli_sessions.client_name", "dhw CLI client label"],
  ["public.cli_authentication_requests.client_name", "dhw CLI client label"],
  // The name an AI assistant's provider publishes, such as "Claude".
  [
    "public.administrator_assistant_connections.client_name",
    "published AI assistant client name",
  ],
  [
    "public.standalone_access_code_attempt_events.name",
    "operator-entered access code label",
  ],
  [
    "public.reservation_access_grants.access_name",
    "Igloohome credential label built from the grant ID",
  ],
  [
    "public.reservation_access_pins.access_name",
    "Igloohome credential label built from the grant ID",
  ],
]);

describe("database schema no-PII persistence", () => {
  test("has no customer contact, billing, or raw payload columns", () => {
    const violations = schemaColumns
      .filter(({ words }) =>
        forbiddenColumnFragments.some((fragment) =>
          containsWordRun(words, fragment)
        )
      )
      .map(({ id }) => id)
      .filter((id) => !allowedColumns.has(id));

    expect(violations).toEqual([]);
  });

  test("keeps every allowlisted exception backed by a real column", () => {
    const columnIds = schemaColumns.map(({ id }) => id);

    for (const allowed of allowedColumns.keys()) {
      expect(columnIds).toContain(allowed);
    }
  });

  test("stores confidential accounting documents and invitee addresses only as pgcrypto ciphertext", () => {
    const binaryColumns = schemaColumns
      .filter(({ sqlType }) => sqlType === "bytea")
      .map(({ id }) => id)
      .toSorted();

    expect(binaryColumns).toEqual([
      "public.accounting_document_snapshots.encrypted_snapshot",
      "public.corrective_documents.encrypted_document",
      "public.invoice_partial_credits.encrypted_document",
      "public.invoice_previews.encrypted_document",
      "public.invoices.encrypted_document",
      "public.reservation_invitees.encrypted_email",
    ]);
  });

  test("keeps structured payloads out of ciphertext, recovery, and delivery ledgers", () => {
    const payloadFreeTables = new Set([
      "accounting_document_snapshots",
      "invoices",
      "invoice_email_deliveries",
      "late_payment_recoveries",
      "reservation_invitee_notices",
    ]);
    const structuredColumns = schemaColumns
      .filter(
        ({ tableName, sqlType }) =>
          payloadFreeTables.has(tableName) &&
          ["json", "jsonb"].includes(sqlType)
      )
      .map(({ id }) => id);

    expect(schemaTables.map(({ name }) => name)).toEqual(
      expect.arrayContaining([...payloadFreeTables])
    );
    expect(structuredColumns).toEqual([]);
  });
});
