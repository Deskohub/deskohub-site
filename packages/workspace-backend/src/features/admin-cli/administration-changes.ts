import {
  type AdministrationOperationReference,
  administrationOperations,
  WorkspaceAdminApi,
} from "@deskohub/workspace-admin-api";
import { staffApiReference } from "@deskohub/workspace-ports";
import type {
  AdminCampaignsRpcs,
  AdminCliSessionRpcs,
  AdminCustomersRpcs,
  AdminDiscountsRpcs,
  AdminEmailsRpcs,
  AdminInvoicesRpcs,
  AdministratorRosterRpcs,
  AdminPassesRpcs,
  AdminPaymentsRpcs,
  AdminReservationsRpcs,
  StandaloneAccessCodeRpcs,
} from "@deskohub/workspace-rpc";
import { Option, Predicate, Schema } from "effect";
import type { Rpc, RpcGroup } from "effect/rpc";

/** One administration change as its record names it. */
export interface AdministrationChange {
  readonly operation: AdministrationOperationReference;
  /** The record the request names, or null when it names none. */
  readonly changedRecordId: string | null;
}

/** The keys that lead to a field of a request. */
type FieldPath = readonly [string, ...string[]];

/**
 * Where a change's record gets the ID of the changed record from:
 *
 * - a path in the request;
 * - `named-as-it-runs`: the request can't name it, because the change creates
 *   it or finds it by something other than its ID, so the code that runs the
 *   change calls `nameChangedRecord`;
 * - `several`: the change has no single record, so its row names none.
 */
type ChangedRecordSource = FieldPath | "named-as-it-runs" | "several";

/**
 * Every administration change, by the operation its record carries, with
 * where the changed record's ID comes from. Only an ID may come from here:
 * never a code, an email address, a name or a message.
 */
export const changedRecordSources = {
  "administration.cancelReservation": ["reservationId"],
  "administration.restoreReservation": ["reservationId"],
  "administration.retryReservationWithdrawal": ["reservationId"],
  "administration.mutateReservationAccess.retry-failed": ["reservationId"],
  "administration.mutateReservationAccess.reissue": ["reservationId"],
  "administration.mutateReservationAccess.confirm-provider-credential-removed":
    ["reservationId"],

  "administration.createInvoice": ["invoiceId"],
  "administration.creditInvoice": ["invoiceId"],
  "administration.resendInvoice": ["invoiceId"],
  "administration.cancelInvoice": ["invoiceId"],
  "administration.archiveInvoice": ["invoiceId"],
  "administration.markInvoicePaid": ["invoiceId"],

  "administration.createStandaloneAccessCode": ["attemptId"],

  "administration.renameSession": ["sessionId"],
  "administration.revokeSession": ["sessionId"],
  // The request carries the one-time login code, which is a credential.
  "AdminCli.approveAuthentication": "named-as-it-runs",

  "administration.mutateDiscounts.create-discount": "named-as-it-runs",
  "administration.mutateDiscounts.update-discount": [
    "mutation",
    "discount",
    "id",
  ],
  "administration.mutateDiscounts.delete-discount": ["mutation", "id"],
  "administration.mutateDiscounts.create-code": "named-as-it-runs",
  "administration.mutateDiscounts.create-customer-code": "named-as-it-runs",
  "administration.mutateDiscounts.update-code": ["mutation", "code", "id"],
  "administration.mutateDiscounts.delete-code": ["mutation", "id"],
  "administration.mutateDiscounts.add-code-customer": ["mutation", "codeId"],
  "administration.mutateDiscounts.remove-code-customer": ["mutation", "codeId"],
  "administration.mutateDiscounts.make-code-unrestricted": [
    "mutation",
    "codeId",
  ],
  "administration.mutateDiscounts.create-voucher": "named-as-it-runs",
  "administration.mutateDiscounts.create-customer-voucher": "named-as-it-runs",
  "administration.mutateDiscounts.update-voucher": [
    "mutation",
    "voucher",
    "id",
  ],
  "administration.mutateDiscounts.delete-voucher": ["mutation", "id"],
  "administration.mutateDiscounts.add-voucher-customer": [
    "mutation",
    "voucherId",
  ],
  "administration.mutateDiscounts.remove-voucher-customer": [
    "mutation",
    "voucherId",
  ],
  "administration.mutateDiscounts.make-voucher-unrestricted": [
    "mutation",
    "voucherId",
  ],
  "administration.mutateDiscounts.set-customer-discount-group": [
    "mutation",
    "customerId",
  ],

  // The request names the account by its email address.
  "administrators.grantAdministrator": "named-as-it-runs",
  "administrators.revokeAdministrator": ["accountId"],

  "campaigns.createCampaignAudience": "named-as-it-runs",
  "campaigns.updateCampaignAudience": ["audienceId"],
  "campaigns.archiveCampaignAudience": ["audienceId"],
  "campaigns.unarchiveCampaignAudience": ["audienceId"],
  "campaigns.deleteCampaignAudience": ["audienceId"],
  "campaigns.createCampaign": "named-as-it-runs",
  "campaigns.updateCampaign": ["campaignId"],
  // The new copy, not the campaign it copies, which stays as it was.
  "campaigns.duplicateCampaign": "named-as-it-runs",
  "campaigns.deleteCampaign": ["campaignId"],
  "campaigns.testSendCampaign": ["campaignId"],
  "campaigns.sendCampaign": ["campaignId"],
  "campaigns.retryCampaign": ["campaignId"],
  "automations.updateAutomationFlow": ["campaignId"],
  "automations.dryRunAutomation": ["campaignId"],
  "automations.activateAutomation": ["campaignId"],
  "automations.pauseAutomation": ["campaignId"],
  "automations.resumeAutomation": ["campaignId"],
  "automations.archiveAutomation": ["campaignId"],

  "AdminEmails.createReusableEmail": "named-as-it-runs",
  "AdminEmails.writeReusableEmail": ["emailId"],
  "AdminEmails.authorizeImageUpload": "named-as-it-runs",

  // A granted pass takes the request's ID as its own.
  "AdminPasses.changePass.grant": ["requestId"],
  "AdminPasses.changePass.reassign": ["change", "passId"],
  "AdminPasses.changePass.validity": ["change", "passId"],
  "AdminPasses.changePass.cancel": ["change", "passId"],

  "administration.retryPassWithdrawal": ["passId"],

  "AdminPayments.recordFioManualRefund": ["settlementId"],
} as const satisfies Record<
  AdministrationOperationReference,
  ChangedRecordSource
> &
  // A new kind of pass change needs an entry, though no API operation has one.
  Record<
    `AdminPasses.changePass.${PayloadOf<"AdminPasses.changePass">["change"]["_tag"]}`,
    ChangedRecordSource
  >;

/**
 * Whether a change can return an answer without having made the change:
 *
 * - `reports-its-verdict`: it can, because the record was already as asked,
 *   the change isn't finished yet or the answer carries a failure, so the code
 *   that makes the answer reports what it did with `reportAnswer`,
 *   `reportChanged` or `reportVerdict`;
 * - `changes-or-fails`: it can't. It fails whenever it doesn't make the
 *   change.
 */
type ChangeAnswer = "reports-its-verdict" | "changes-or-fails";

/** Every administration change; the type demands an entry for each. */
export const changeAnswers = {
  "administration.cancelReservation": "reports-its-verdict",
  "administration.restoreReservation": "reports-its-verdict",
  "administration.retryReservationWithdrawal": "reports-its-verdict",
  "administration.mutateReservationAccess.retry-failed": "reports-its-verdict",
  "administration.mutateReservationAccess.reissue": "reports-its-verdict",
  "administration.mutateReservationAccess.confirm-provider-credential-removed":
    "reports-its-verdict",
  "administration.createInvoice": "reports-its-verdict",
  "administration.creditInvoice": "reports-its-verdict",
  "administration.resendInvoice": "reports-its-verdict",
  "administration.cancelInvoice": "reports-its-verdict",
  "administration.archiveInvoice": "reports-its-verdict",
  "administration.markInvoicePaid": "reports-its-verdict",
  "administration.createStandaloneAccessCode": "reports-its-verdict",
  "administration.renameSession": "reports-its-verdict",
  "administration.revokeSession": "reports-its-verdict",
  "AdminCli.approveAuthentication": "reports-its-verdict",
  "administration.mutateDiscounts.create-discount": "changes-or-fails",
  "administration.mutateDiscounts.update-discount": "changes-or-fails",
  "administration.mutateDiscounts.delete-discount": "changes-or-fails",
  "administration.mutateDiscounts.create-code": "changes-or-fails",
  "administration.mutateDiscounts.create-customer-code": "changes-or-fails",
  "administration.mutateDiscounts.update-code": "changes-or-fails",
  "administration.mutateDiscounts.delete-code": "changes-or-fails",
  "administration.mutateDiscounts.add-code-customer": "reports-its-verdict",
  "administration.mutateDiscounts.remove-code-customer": "changes-or-fails",
  "administration.mutateDiscounts.make-code-unrestricted":
    "reports-its-verdict",
  "administration.mutateDiscounts.create-voucher": "changes-or-fails",
  "administration.mutateDiscounts.create-customer-voucher": "changes-or-fails",
  "administration.mutateDiscounts.update-voucher": "changes-or-fails",
  "administration.mutateDiscounts.delete-voucher": "changes-or-fails",
  "administration.mutateDiscounts.add-voucher-customer": "reports-its-verdict",
  "administration.mutateDiscounts.remove-voucher-customer": "changes-or-fails",
  "administration.mutateDiscounts.make-voucher-unrestricted":
    "reports-its-verdict",
  "administration.mutateDiscounts.set-customer-discount-group":
    "reports-its-verdict",
  "administrators.grantAdministrator": "reports-its-verdict",
  "administrators.revokeAdministrator": "reports-its-verdict",
  "campaigns.createCampaignAudience": "changes-or-fails",
  "campaigns.updateCampaignAudience": "changes-or-fails",
  "campaigns.archiveCampaignAudience": "reports-its-verdict",
  "campaigns.unarchiveCampaignAudience": "reports-its-verdict",
  "campaigns.deleteCampaignAudience": "changes-or-fails",
  "campaigns.createCampaign": "changes-or-fails",
  "campaigns.updateCampaign": "changes-or-fails",
  "campaigns.duplicateCampaign": "changes-or-fails",
  "campaigns.deleteCampaign": "changes-or-fails",
  "campaigns.testSendCampaign": "changes-or-fails",
  "campaigns.sendCampaign": "reports-its-verdict",
  "campaigns.retryCampaign": "reports-its-verdict",
  "automations.updateAutomationFlow": "changes-or-fails",
  "automations.dryRunAutomation": "reports-its-verdict",
  "automations.activateAutomation": "reports-its-verdict",
  "automations.pauseAutomation": "reports-its-verdict",
  "automations.resumeAutomation": "reports-its-verdict",
  "automations.archiveAutomation": "reports-its-verdict",
  "AdminEmails.createReusableEmail": "changes-or-fails",
  "AdminEmails.writeReusableEmail": "changes-or-fails",
  "AdminEmails.authorizeImageUpload": "changes-or-fails",
  "AdminPasses.changePass.grant": "reports-its-verdict",
  "AdminPasses.changePass.reassign": "reports-its-verdict",
  "AdminPasses.changePass.validity": "reports-its-verdict",
  "AdminPasses.changePass.cancel": "reports-its-verdict",
  "administration.retryPassWithdrawal": "reports-its-verdict",
  "AdminPayments.recordFioManualRefund": "reports-its-verdict",
} as const satisfies Record<keyof typeof changedRecordSources, ChangeAnswer>;

const answers: ReadonlyMap<string, ChangeAnswer> = new Map(
  Object.entries(changeAnswers)
);

/** An operation the catalogue doesn't know is held to report its verdict. */
export const reportsItsVerdict = (
  operation: AdministrationOperationReference
) => answers.get(operation) !== "changes-or-fails";

const recordSources: ReadonlyMap<string, ChangedRecordSource> = new Map(
  Object.entries(changedRecordSources)
);

/**
 * What a record ID looks like: a UUID, a provider's number, a slug or a
 * storage path. An email address, a name or a message doesn't, so none can
 * reach the record through a wrong path.
 */
const RecordId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_/-]{1,255}$/)
);

/** The ID to store, or null for a value that doesn't look like one. */
export const storableRecordId = <Id>(id: Id): string | null =>
  Option.getOrNull(Schema.decodeUnknownOption(RecordId)(id));

/**
 * The change a request makes. `fields` are its parameters and body, decoded
 * or not: a field that is missing or no ID leaves the record without one.
 */
export const administrationChange = <Fields>(
  operation: AdministrationOperationReference,
  fields: Fields
): AdministrationChange => {
  const source = recordSources.get(operation);
  if (source === undefined || Predicate.isString(source)) {
    return { operation, changedRecordId: null };
  }
  return {
    operation,
    changedRecordId: storableRecordId(fieldAt(fields, source)),
  };
};

/** The own field at `path`, or undefined when a step of it is missing. */
const fieldAt = <Fields>(fields: Fields, path: FieldPath) =>
  path.reduce<unknown>(
    (value, key) =>
      Predicate.hasProperty(value, key) && Object.hasOwn(value, key)
        ? value[key]
        : undefined,
    fields
  );

/** Every RPC the administration website calls as an administrator. */
type AdministrationRpc = RpcGroup.Rpcs<
  | typeof AdminCampaignsRpcs
  | typeof AdminCliSessionRpcs
  | typeof AdminCustomersRpcs
  | typeof AdminDiscountsRpcs
  | typeof AdminEmailsRpcs
  | typeof AdministratorRosterRpcs
  | typeof AdminInvoicesRpcs
  | typeof AdminPassesRpcs
  | typeof AdminPaymentsRpcs
  | typeof AdminReservationsRpcs
  | typeof StandaloneAccessCodeRpcs
>;

export type AdministrationRpcTag = AdministrationRpc["_tag"];

type PayloadOf<Tag extends AdministrationRpcTag> = Rpc.Payload<
  Extract<AdministrationRpc, { readonly _tag: Tag }>
>;

type FieldsOf<Payload> = { readonly [Key in keyof Payload]: unknown };

/** The payload fields that pick the operation of an RPC with several. */
interface OperationPickers {
  readonly "AdminCampaigns.runOperation": { readonly operation: string };
  readonly "AdminDiscounts.mutate": {
    readonly mutation: {
      readonly kind: PayloadOf<"AdminDiscounts.mutate">["mutation"]["kind"];
    };
  };
  readonly "AdminPasses.changePass": {
    readonly change: {
      readonly _tag: PayloadOf<"AdminPasses.changePass">["change"]["_tag"];
    };
  };
  readonly "AdminReservations.mutateAccess": {
    readonly mutation: {
      readonly kind: PayloadOf<"AdminReservations.mutateAccess">["mutation"]["kind"];
    };
  };
}

/**
 * An administration RPC's payload as its record reads it: every field of the
 * contract, and the values of the ones that pick the operation. The website
 * passes its own input here when it runs the operation itself, so values it
 * holds in its own types fit.
 */
export type AdministrationRpcFields<Tag extends AdministrationRpcTag> =
  FieldsOf<PayloadOf<Tag>> &
    (Tag extends keyof OperationPickers ? OperationPickers[Tag] : unknown);

/**
 * What an administration RPC does:
 *
 * - `read`: changes nothing, so it leaves no record;
 * - `change`: recorded under the operation `dhw` and the administrator
 *   assistants record it under, or its own name when they have none;
 * - `campaign-operation`: runs the campaign operation its payload names, which
 *   declares whether it reads;
 * - a path: one of several changes, told apart by the field there, recorded
 *   under `operation` with that field's value.
 */
type AdministrationRpcClassification =
  | "read"
  | "change"
  | "campaign-operation"
  | {
      readonly operation: AdministrationOperationReference;
      readonly variant: FieldPath;
    };

const campaignOperations: ReadonlyMap<
  string,
  {
    readonly reference: AdministrationOperationReference;
    readonly read: boolean;
  }
> = new Map(
  administrationOperations(WorkspaceAdminApi).flatMap(
    ({ access, endpoint, group, reference }) =>
      (group === "campaigns" || group === "automations") &&
      access._tag === "Operation"
        ? [
            [
              endpoint,
              { reference, read: access.behavior.kind === "read" },
            ] as const,
          ]
        : []
  )
);

/** Every administration RPC; the type demands an entry for each. */
export const administrationRpcs = {
  "AdminAccess.listAdministrators": "read",
  "AdminAccess.grantAdministrator": "change",
  "AdminAccess.revokeAdministrator": "change",
  "AdminAccess.createStandaloneAccessCode": "change",

  "AdminCampaigns.listPublishedEmails": "read",
  "AdminCampaigns.listDiscountGroups": "read",
  "AdminCampaigns.runOperation": "campaign-operation",

  "AdminCli.describeApproval": "read",
  "AdminCli.listSessions": "read",
  "AdminCli.approveAuthentication": "change",
  "AdminCli.renameSession": "change",
  "AdminCli.revokeSession": "change",

  "AdminCustomers.exportCustomers": "read",
  "AdminCustomers.getCustomer": "read",
  "AdminCustomers.getCustomerActivity": "read",
  "AdminCustomers.getCustomerReservationActivity": "read",
  "AdminCustomers.listCustomerReservations": "read",
  "AdminCustomers.listCustomers": "read",
  "AdminCustomers.searchCustomers": "read",

  "AdminDiscounts.codesPage": "read",
  "AdminDiscounts.customerCodeCreation": "read",
  "AdminDiscounts.customerSections": "read",
  "AdminDiscounts.customerVoucherCreation": "read",
  "AdminDiscounts.dashboard": "read",
  "AdminDiscounts.getCode": "read",
  "AdminDiscounts.getVoucher": "read",
  "AdminDiscounts.salesPage": "read",
  "AdminDiscounts.vouchersPage": "read",
  "AdminDiscounts.mutate": {
    operation: "administration.mutateDiscounts",
    variant: ["mutation", "kind"],
  },

  "AdminEmails.getReusableEmail": "read",
  "AdminEmails.listLibrary": "read",
  "AdminEmails.previewDraft": "read",
  "AdminEmails.authorizeImageUpload": "change",
  "AdminEmails.createReusableEmail": "change",
  "AdminEmails.writeReusableEmail": "change",

  "AdminInvoices.getInvoice": "read",
  "AdminInvoices.getInvoiceBreadcrumb": "read",
  "AdminInvoices.getInvoiceCorrectiveDocumentPdf": "read",
  "AdminInvoices.getInvoicePartialCreditPdf": "read",
  "AdminInvoices.getInvoiceCreationDefaults": "read",
  "AdminInvoices.getInvoicePdf": "read",
  "AdminInvoices.getInvoicePreviewPdf": "read",
  "AdminInvoices.listInvoices": "read",
  "AdminInvoices.previewInvoice": "read",
  "AdminInvoices.previewInvoiceCancellation": "read",
  "AdminInvoices.searchInvoiceCustomers": "read",
  "AdminInvoices.archiveInvoice": "change",
  "AdminInvoices.cancelInvoice": "change",
  "AdminInvoices.createInvoice": "change",
  "AdminInvoices.creditInvoice": "change",
  "AdminInvoices.markInvoicePaid": "change",
  "AdminInvoices.resendInvoice": "change",

  "AdminPasses.getPass": "read",
  "AdminPasses.getAvailability": "read",
  "AdminPasses.listCustomerPasses": "read",
  "AdminPasses.listHeldChanges": "read",
  "AdminPasses.listHeldWithdrawals": "read",
  "AdminPasses.listPasses": "read",
  "AdminPasses.listReservationPassLinks": "read",
  "AdminPasses.listUnreleased": "read",
  "AdminPasses.changePass": {
    operation: "AdminPasses.changePass",
    variant: ["change", "_tag"],
  },
  "AdminPasses.retryWithdrawal": "change",

  "AdminPayments.listFioOrderMovements": "read",
  "AdminPayments.listFioSettlementQueue": "read",
  "AdminPayments.listOperations": "read",
  "AdminPayments.listOrders": "read",
  "AdminPayments.loadOperation": "read",
  "AdminPayments.loadOrder": "read",
  "AdminPayments.recordFioManualRefund": "change",

  "AdminReservations.countReservationsNeedingAttention": "read",
  "AdminReservations.countReservationsNeedingRefund": "read",
  "AdminReservations.exportReservations": "read",
  "AdminReservations.findReservationId": "read",
  "AdminReservations.getBooking": "read",
  "AdminReservations.getBookingBreadcrumb": "read",
  "AdminReservations.getOverview": "read",
  "AdminReservations.getReservation": "read",
  "AdminReservations.getReservationActivity": "read",
  "AdminReservations.getReservationOverview": "read",
  "AdminReservations.getReservationProduct": "read",
  "AdminReservations.listBookings": "read",
  "AdminReservations.listReservations": "read",
  "AdminReservations.cancelReservation": "change",
  "AdminReservations.restoreReservation": "change",
  "AdminReservations.settleWithdrawal": "change",
  "AdminReservations.mutateAccess": {
    operation: "administration.mutateReservationAccess",
    variant: ["mutation", "kind"],
  },
} as const satisfies {
  readonly [Tag in AdministrationRpcTag]: AdministrationRpcClassification;
};

export const isAdministrationRpc = (tag: string): tag is AdministrationRpcTag =>
  Object.hasOwn(administrationRpcs, tag);

/** The change a call of an administration RPC makes, or none for a read. */
export const administrationCallChange = <Payload>(
  tag: AdministrationRpcTag,
  payload: Payload
): Option.Option<AdministrationChange> => {
  const classified: AdministrationRpcClassification = administrationRpcs[tag];
  if (classified === "read") return Option.none();
  if (classified === "change") {
    return Option.some(administrationChange(staffApiReference(tag), payload));
  }
  if (classified === "campaign-operation") {
    return campaignOperationChange(payload);
  }
  const variant = fieldAt(payload, classified.variant);
  return Option.some(
    administrationChange(
      Predicate.isString(variant)
        ? `${classified.operation}.${variant}`
        : classified.operation,
      payload
    )
  );
};

const campaignOperationChange = <Payload>(payload: Payload) => {
  const name = fieldAt(payload, ["operation"]);
  const input = fieldAt(payload, ["input"]);
  const declared = Predicate.isString(name)
    ? campaignOperations.get(name)
    : undefined;
  // An operation the registry doesn't know is recorded, not trusted.
  if (declared === undefined) {
    return Option.some(
      administrationChange("AdminCampaigns.runOperation", input)
    );
  }
  return declared.read
    ? Option.none()
    : Option.some(administrationChange(declared.reference, input));
};

/** What an administration RPC the website runs changes, if anything. */
export interface AdministrationRpcChange {
  readonly rpc: AdministrationRpcTag;
  readonly change: Option.Option<AdministrationChange>;
}

/**
 * {@link administrationCallChange} for the website's own run of an RPC's
 * operation: `payload` must have the fields of the RPC's contract.
 */
export const administrationRpcChange = <Tag extends AdministrationRpcTag>(
  rpc: Tag,
  payload: AdministrationRpcFields<Tag>
): AdministrationRpcChange => ({
  rpc,
  change: administrationCallChange(rpc, payload),
});
