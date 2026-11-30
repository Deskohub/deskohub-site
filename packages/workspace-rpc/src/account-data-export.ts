import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { CallerContext, RequireCustomer } from "./caller";

/**
 * The session has no active account whose data it may export: signed out,
 * unverified, no linked Dotypos customer, a review account, or deletion
 * pending.
 */
export class AccountDataExportUnavailable extends Schema.TaggedError<AccountDataExportUnavailable>()(
  "AccountDataExportUnavailable",
  {}
) {}

/** Which step failed and how; the only detail a load failure keeps. */
export class AccountDataExportLoadFailed extends Schema.TaggedError<AccountDataExportLoadFailed>()(
  "AccountDataExportLoadFailed",
  {
    code: Schema.Literals([
      "account.authority",
      "dotypos.profile",
      "reservations.workspace",
      "reservations.dotypos",
      "payments",
      "late-payment-recoveries",
      "discount-applications",
      "invoices",
      "invoice-deliveries",
      "marketing-consent",
      "legal-evidence",
      "access-grants",
      "withdrawals",
      "archive",
    ]),
    kind: Schema.Literals(["unreadable", "over-limit"]),
  }
) {}

/**
 * Each archive section's owner projection as JSON, keyed by its archive
 * entry name. Instants are ISO strings and amounts exact minor-unit money.
 */
export const AccountDataExportSectionContents = Schema.Struct({
  "identity.json": Schema.Json,
  "dotypos-profile.json": Schema.Json,
  "reservation-history.json": Schema.Json,
  "workspace-reservations.json": Schema.Json,
  "payments.json": Schema.Json,
  "discount-applications.json": Schema.Json,
  "invoices.json": Schema.Json,
  "consents.json": Schema.Json,
  "access-grants.json": Schema.Json,
  "withdrawals.json": Schema.Json,
});

/** The authorized export: when it was read and every section's contents. */
export const AccountDataExportSnapshot = Schema.Struct({
  /** An ISO instant. */
  generatedAt: Schema.String,
  sections: AccountDataExportSectionContents,
});

/**
 * The signed-in customer's own data export, which the website packs into
 * the downloadable archive.
 */
export class AccountDataExportRpcs extends RpcGroup.make(
  /**
   * Succeeds exactly when the snapshot would authorize the caller, reading
   * only the account's authority, so the legal page offers the download to
   * the sessions the export serves.
   */
  Rpc.make("AccountDataExport.availability", {
    error: Schema.Union([
      AccountDataExportUnavailable,
      AccountDataExportLoadFailed,
    ]),
  }).middleware(RequireCustomer),
  Rpc.make("AccountDataExport.snapshot", {
    success: AccountDataExportSnapshot,
    error: Schema.Union([
      AccountDataExportUnavailable,
      AccountDataExportLoadFailed,
    ]),
  }).middleware(RequireCustomer)
).middleware(CallerContext) {}
