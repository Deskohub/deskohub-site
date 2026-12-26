/**
 * The client-safe catalog of the account data export archive: its schema
 * version and the exact, ordered list of archive entries. Both the backend
 * assembler and the account UI consume this module, so it must never import
 * a server-only capability.
 */

/**
 * The version of the exported archive shape. Increase it whenever an
 * exported section's meaning changes, never to flag data freshness.
 */
export const accountDataExportSchemaVersion = 7;

/**
 * The fixed manifest entry name. Every other archive entry must appear in
 * the manifest's section or document list; no other entry may exist.
 */
export const accountDataExportManifestPath = "manifest.json";

/**
 * One archive section: its fixed file name and the fixed English sentence
 * the manifest uses to describe it. The manifest text is English by design
 * (the archive is a stable machine-readable document); the account UI
 * presents localized section names from the message catalogs instead.
 */
export type AccountDataExportSection = {
  readonly path: string;
  readonly manifestDescription: string;
};

/**
 * The allowlisted archive sections in their fixed order. Everything the ZIP
 * contains comes from these projections; anything not expressible as one of
 * them is excluded and routed to the full manual access path.
 */
export const accountDataExportSections = [
  {
    path: "identity.json",
    manifestDescription:
      "Your account identity: the account identifier, the verified login email, the stored display name, your saved language preference (null when you never chose one), account timestamps, and the deletion-request status.",
  },
  {
    path: "passkeys.json",
    manifestDescription:
      "The passkeys registered for signing in to your account: each passkey's label, the authenticator provider it was recognized as, and when it was added. No public keys, credential identifiers, or signature counters.",
  },
  {
    path: "connected-assistants.json",
    manifestDescription:
      "The AI assistants you connected to your account: each assistant's client identifier, name, and host, the permissions you granted, whether it may use administration tools, and when you connected it and last changed its permissions. No access or refresh tokens or client secrets.",
  },
  {
    path: "dotypos-profile.json",
    manifestDescription:
      "Your customer profile held by the booking system: names, phone number, and billing details. Null when no profile exists.",
  },
  {
    path: "reservation-history.json",
    manifestDescription:
      "Reservation summaries from the booking system for the reservations made for you as the customer, including current and past reservations: product, times, seats, and status.",
  },
  {
    path: "workspace-reservations.json",
    manifestDescription:
      "The workspace reservation records behind your bookings: product purpose, reservation, payment, and fulfillment state, and lifecycle timestamps.",
  },
  {
    path: "payments.json",
    manifestDescription:
      "Payment attempts for your reservations: provider kind, status, refund state, the amount and any refunded amount as exact money values in minor currency units, timestamps, and any late-payment recovery outcome. No payment credentials or provider secrets.",
  },
  {
    path: "discount-applications.json",
    manifestDescription:
      "Discounts applied to your payments: label, the amounts before and after, and when each application was recorded.",
  },
  {
    path: "invoices.json",
    manifestDescription:
      "Metadata of invoices issued to you: invoice number, issue date, whether and when the invoice was cancelled with the number of the credit note that cancelled it, whether it was hidden from the administration's invoice list, and the delivery status of the customer invoice email. The invoice and credit note PDF documents are separate archive entries listed under documents.",
  },
  {
    path: "consents.json",
    manifestDescription:
      "Your current marketing communication consent record, the earlier ones it replaced with when each was given and withdrawn, your analytics cookie consent decisions with where each was made, and the legal-acceptance evidence events recorded for your reservations, each with the hash of the document version stored when it was recorded.",
  },
  {
    path: "access-grants.json",
    manifestDescription:
      "Door-access grants for your reservations: grant state and the access interval, and for every PIN issued the hours the lock accepts it, when it was issued, and when and why it was replaced or withdrawn. No access codes, PINs, or credentials.",
  },
  {
    path: "withdrawals.json",
    manifestDescription:
      "Your online withdrawals from contracts: which contract, when you submitted the withdrawal, the amount paid and the amount owed back as exact money values in minor currency units, and whether processing is complete. The confirmation email itself is not stored.",
  },
] as const satisfies readonly AccountDataExportSection[];

/** One allowlisted archive section's file name. */
export type AccountDataExportSectionPath =
  (typeof accountDataExportSections)[number]["path"];

/**
 * One kind of PDF document the archive carries beside its sections: the
 * directory its entries sit in and the fixed English sentence the manifest
 * describes each entry with. Each entry is named `<directory><number>.pdf`
 * after the document's own number, and the manifest lists every entry.
 */
export type AccountDataExportDocumentKind = {
  readonly kind: string;
  readonly directory: string;
  readonly manifestDescription: string;
};

/** The PDF document kinds in their fixed order. */
export const accountDataExportDocumentKinds = [
  {
    kind: "invoice",
    directory: "invoices/",
    manifestDescription:
      "An invoice issued to you as a PDF, named after its invoice number.",
  },
  {
    kind: "corrective-document",
    directory: "corrective-documents/",
    manifestDescription:
      "The credit note that cancelled one of your invoices as a PDF, named after its document number.",
  },
] as const satisfies readonly AccountDataExportDocumentKind[];

/** One PDF document kind's identifier. */
export type AccountDataExportDocumentKindName =
  (typeof accountDataExportDocumentKinds)[number]["kind"];

/**
 * The fixed human-readable note carried in the manifest and every archive
 * consumer. It states the snapshot's non-atomic assembly so the reader of
 * the downloaded file cannot mistake it for a single consistent copy.
 */
export const accountDataExportNonAtomicityNote =
  "This archive was assembled during a single request from different systems. It is not an atomic cross-system transaction: data changed concurrently may appear in only some entries.";

/**
 * The fixed human-readable completeness note. The archive is deliberately
 * wider than the raw account record, but it is NOT a claim of full GDPR
 * compliance or completeness; records outside these sections remain
 * available through the full statutory access path.
 */
export const accountDataExportCompletenessNote =
  "This archive is not a complete copy of every record Deskohub holds about you. Credentials and secrets, session data, analytics and logs held by our processors, and other retained records are excluded here and remain available through a full data-protection request.";
