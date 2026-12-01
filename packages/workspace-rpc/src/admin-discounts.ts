import {
  AdministrationDiscountCodeClaimId,
  AdministrationDiscountCodeCreateInput,
  AdministrationDiscountCodeId,
  AdministrationDiscountDefinitionInput,
  AdministrationDiscountMutation,
  AdministrationDiscountMutationResult,
  AdministrationDiscountUpdateInput,
  AdministrationDotyposCustomerId,
  AdministrationDotyposDiscountGroupId,
  AdministrationMoney,
  AdministrationPaymentAttemptId,
  AdministrationStoredDiscountId,
  AdministrationVoucherClaimId,
  AdministrationVoucherId,
  AdministrationWorkspaceReservationId,
} from "@deskohub/workspace-admin-api/workspace-admin-api";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { AdminCustomerProfileView } from "./admin-customers";
import { Mutation } from "./cache-tags";
import { CallerContext, RequireAdministrator } from "./caller";

// The domain package stays outside the contract, so the shapes it defines
// are restated here under the same brands. Instants travel as ISO strings.
const Instant = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/)
);
const ServiceDate = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)
).pipe(Schema.brand("PlainDate"));

const DiscountLabels = Schema.Struct({
  "en-US": Schema.String,
  "cs-CZ": Schema.String,
});

const DiscountAdjustment = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("percentage"),
    basisPoints: Schema.Number,
  }),
  Schema.Struct({ kind: Schema.Literal("fixed"), amount: AdministrationMoney }),
]);

const PassTier = Schema.Literals([
  "open-space",
  "reserved-desk",
  "reserved-desk-workstation",
]);

/**
 * A product a discount applies to, passes included. A pass target without a
 * tier (and, for entry packs, a size) covers every pass of that kind; the
 * backend decodes mutations against the domain's stricter targets.
 */
const ProductTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("cowork"),
    tier: Schema.optional(Schema.Literals(["open-space", "reserved-desk"])),
  }),
  Schema.Struct({ kind: Schema.Literal("meeting-room") }),
  Schema.Struct({ kind: Schema.Literal("office") }),
  Schema.Struct({ kind: Schema.Literal("table") }),
  Schema.Struct({
    kind: Schema.Literal("entry-pack"),
    tier: Schema.optionalKey(PassTier),
    size: Schema.optionalKey(Schema.Literals([5, 10])),
  }),
  Schema.Struct({
    kind: Schema.Literal("unlimited"),
    tier: Schema.optionalKey(PassTier),
  }),
]);

const ClaimState = Schema.Literals(["reserved", "redeemed", "released"]);

export const AdminDiscount = Schema.Struct({
  id: AdministrationStoredDiscountId,
  labels: DiscountLabels,
  adjustment: DiscountAdjustment,
  products: Schema.Array(ProductTarget),
  codeCount: Schema.Number,
  createdAt: Instant,
  updatedAt: Instant,
});

export const AdminDiscountCode = Schema.Struct({
  id: AdministrationDiscountCodeId,
  discountId: AdministrationStoredDiscountId,
  code: Schema.String,
  enabled: Schema.Boolean,
  validFrom: Schema.NullOr(Instant),
  validUntil: Schema.NullOr(Instant),
  maxUses: Schema.NullOr(Schema.Number),
  maxUsesPerCustomer: Schema.NullOr(Schema.Number),
  audienceSize: Schema.Number,
  audienceCustomerIds: Schema.Array(AdministrationDotyposCustomerId),
  reservedUses: Schema.Number,
  redeemedUses: Schema.Number,
  releasedUses: Schema.Number,
  remainingUses: Schema.NullOr(Schema.Number),
  createdAt: Instant,
  updatedAt: Instant,
  serviceDateFrom: Schema.NullOr(ServiceDate),
  serviceDateUntil: Schema.NullOr(ServiceDate),
});

export const AdminVoucher = Schema.Struct({
  id: AdministrationVoucherId,
  issuedCredit: AdministrationMoney,
  remainingCredit: AdministrationMoney,
  code: Schema.String,
  enabled: Schema.Boolean,
  validFrom: Schema.NullOr(Instant),
  validUntil: Schema.NullOr(Instant),
  audienceSize: Schema.Number,
  audienceCustomerIds: Schema.Array(AdministrationDotyposCustomerId),
  reservedUses: Schema.Number,
  redeemedUses: Schema.Number,
  releasedUses: Schema.Number,
  createdAt: Instant,
  updatedAt: Instant,
});

const claimFields = {
  dotyposCustomerId: AdministrationDotyposCustomerId,
  state: ClaimState,
  paymentAttemptId: AdministrationPaymentAttemptId,
  workspaceReservationId: Schema.NullOr(AdministrationWorkspaceReservationId),
  appliedAmount: AdministrationMoney,
  reservationExpiresAt: Instant,
  reservedAt: Instant,
  redeemedAt: Schema.NullOr(Instant),
  releasedAt: Schema.NullOr(Instant),
  releaseReason: Schema.NullOr(Schema.String),
};

export const AdminDiscountCodeClaim = Schema.Struct({
  id: AdministrationDiscountCodeClaimId,
  codeId: AdministrationDiscountCodeId,
  ...claimFields,
});

export const AdminVoucherClaim = Schema.Struct({
  id: AdministrationVoucherClaimId,
  voucherId: AdministrationVoucherId,
  ...claimFields,
});

const AudienceCustomer = Schema.Struct({
  customerId: AdministrationDotyposCustomerId,
  customer: Schema.NullOr(AdminCustomerProfileView),
});

export const AdminDiscountCodeDetail = Schema.Struct({
  code: AdminDiscountCode,
  discountLabel: Schema.String,
  discountLabels: DiscountLabels,
  customers: Schema.Array(AudienceCustomer),
  claims: Schema.Array(AdminDiscountCodeClaim),
});

export const AdminVoucherDetail = Schema.Struct({
  voucher: AdminVoucher,
  customers: Schema.Array(AudienceCustomer),
  claims: Schema.Array(AdminVoucherClaim),
});

export const AdminCalendarSale = Schema.Struct({
  /** The Google Calendar event ID, or its iCalendar UID when it has none. */
  eventReference: Schema.optionalKey(Schema.NonEmptyString),
  title: Schema.String,
  description: Schema.String,
  start: Schema.String,
  end: Schema.String,
  status: Schema.String,
  eventUrl: Schema.String,
  association: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("associated"),
      discountId: AdministrationStoredDiscountId,
      discountLabel: Schema.String,
    }),
    Schema.Struct({ kind: Schema.Literal("missing-description") }),
    Schema.Struct({ kind: Schema.Literal("invalid-description") }),
    Schema.Struct({
      kind: Schema.Literal("missing-discount"),
      discountId: AdministrationStoredDiscountId,
    }),
  ]),
});

const CalendarSales = Schema.Struct({
  events: Schema.Array(AdminCalendarSale),
  unavailable: Schema.Boolean,
  calendarUrl: Schema.String,
  from: Schema.String,
  to: Schema.String,
});

export const AdminDiscountDashboard = Schema.Struct({
  discounts: Schema.Array(AdminDiscount),
  codes: Schema.Array(AdminDiscountCode),
  vouchers: Schema.Array(AdminVoucher),
  calendar: CalendarSales,
});

export const AdminDiscountCodesPage = Schema.Struct({
  codes: Schema.Array(AdminDiscountCode),
  discounts: Schema.Array(AdminDiscount),
});

export const AdminDiscountSalesPage = Schema.Struct({
  calendar: CalendarSales,
  discounts: Schema.Array(AdminDiscount),
});

export const AdminDiscountVouchersPage = Schema.Struct({
  vouchers: Schema.Array(AdminVoucher),
});

/** What the customer detail's discount sections show of one customer. */
export const AdminCustomerDiscountSections = Schema.Struct({
  discountGroups: Schema.Array(
    Schema.Struct({
      id: AdministrationDotyposDiscountGroupId,
      name: Schema.String,
      basisPoints: Schema.Number,
    })
  ),
  codes: Schema.Array(
    Schema.Struct({
      ...AdminDiscountCode.fields,
      discountAdjustment: DiscountAdjustment,
      discountLabel: Schema.String,
      discountLabels: DiscountLabels,
      eligible: Schema.Boolean,
    })
  ),
  claims: Schema.Array(AdminDiscountCodeClaim),
  vouchers: Schema.Array(
    Schema.Struct({ ...AdminVoucher.fields, eligible: Schema.Boolean })
  ),
  voucherClaims: Schema.Array(AdminVoucherClaim),
});

export const AdminCustomerCodeCreation = Schema.Struct({
  customer: AdminCustomerProfileView,
  discounts: Schema.Array(
    Schema.Struct({
      id: AdministrationStoredDiscountId,
      labels: DiscountLabels,
    })
  ),
});

export const AdminCustomerVoucherCreation = Schema.Struct({
  customer: AdminCustomerProfileView,
});

/** A record lookup: absent when no such record (or customer) exists. */
const Lookup = <S extends Schema.Top>(record: S) =>
  Schema.Union([
    Schema.Struct({ kind: Schema.Literal("absent") }),
    Schema.Struct({ kind: Schema.Literal("found"), record }),
  ]);

export const AdminDiscountCodeLookup = Lookup(AdminDiscountCodeDetail);
export const AdminVoucherLookup = Lookup(AdminVoucherDetail);
export const AdminCustomerCodeCreationLookup = Lookup(
  AdminCustomerCodeCreation
);
export const AdminCustomerVoucherCreationLookup = Lookup(
  AdminCustomerVoucherCreation
);

export const AdminDiscountCodeRequest = Schema.Struct({
  codeId: AdministrationDiscountCodeId,
});
export const AdminVoucherRequest = Schema.Struct({
  voucherId: AdministrationVoucherId,
});
export const AdminDiscountCustomerRequest = Schema.Struct({
  customerId: AdministrationDotyposCustomerId,
});

const discountProducts = Schema.NonEmptyArray(ProductTarget);
const discountDefinition = Schema.Struct({
  ...AdministrationDiscountDefinitionInput.fields,
  products: discountProducts,
});

// Tag fresh unions so the released v1 schemas are left untouched.
const v1Selections = Schema.Union(
  AdministrationDiscountCodeCreateInput.fields.discount.members
).pipe(Schema.toTaggedUnion("kind")).cases;

const discountSelection = Schema.Union(
  Object.values({
    ...v1Selections,
    new: Schema.Struct({
      ...v1Selections.new.fields,
      discount: discountDefinition,
    }),
  })
);

const v1Mutations = Schema.Union(AdministrationDiscountMutation.members).pipe(
  Schema.toTaggedUnion("kind")
).cases;

/**
 * A discount mutation as the Admin UI sends it: the administration API's
 * mutations, whose discounts may also target passes.
 */
export const AdminDiscountMutation = Schema.Union(
  Object.values({
    ...v1Mutations,
    "create-discount": Schema.Struct({
      ...v1Mutations["create-discount"].fields,
      discount: discountDefinition,
    }),
    "update-discount": Schema.Struct({
      ...v1Mutations["update-discount"].fields,
      discount: Schema.Struct({
        ...AdministrationDiscountUpdateInput.fields,
        products: discountProducts,
      }),
    }),
    "create-code": Schema.Struct({
      ...v1Mutations["create-code"].fields,
      discount: discountSelection,
    }),
    "create-customer-code": Schema.Struct({
      ...v1Mutations["create-customer-code"].fields,
      discount: discountSelection,
    }),
  })
);

export const AdminDiscountMutationRequest = Schema.Struct({
  mutation: AdminDiscountMutation,
});

export class AdminDiscountsUnavailable extends Schema.TaggedError<AdminDiscountsUnavailable>()(
  "AdminDiscountsUnavailable",
  {}
) {}

/**
 * A discount mutation the administration refused, with the stable failure
 * code the operator's message is chosen by.
 */
export class AdminDiscountMutationRefused extends Schema.TaggedError<AdminDiscountMutationRefused>()(
  "AdminDiscountMutationRefused",
  {
    kind: Schema.Literals(["not-found", "conflict"]),
    code: Schema.String,
    message: Schema.String,
  }
) {}

const Empty = Schema.Struct({});

/**
 * Discount administration: the discount, code, voucher, and calendar sale
 * pages, the customer detail's discount sections, and every discount
 * mutation.
 */
export class AdminDiscountsRpcs extends RpcGroup.make(
  Rpc.make("AdminDiscounts.dashboard", {
    payload: Empty,
    success: AdminDiscountDashboard,
    error: AdminDiscountsUnavailable,
  }),
  Rpc.make("AdminDiscounts.codesPage", {
    payload: Empty,
    success: AdminDiscountCodesPage,
    error: AdminDiscountsUnavailable,
  }),
  Rpc.make("AdminDiscounts.salesPage", {
    payload: Empty,
    success: AdminDiscountSalesPage,
    error: AdminDiscountsUnavailable,
  }),
  Rpc.make("AdminDiscounts.vouchersPage", {
    payload: Empty,
    success: AdminDiscountVouchersPage,
    error: AdminDiscountsUnavailable,
  }),
  Rpc.make("AdminDiscounts.getCode", {
    payload: AdminDiscountCodeRequest,
    success: AdminDiscountCodeLookup,
    error: AdminDiscountsUnavailable,
  }),
  Rpc.make("AdminDiscounts.getVoucher", {
    payload: AdminVoucherRequest,
    success: AdminVoucherLookup,
    error: AdminDiscountsUnavailable,
  }),
  Rpc.make("AdminDiscounts.customerCodeCreation", {
    payload: AdminDiscountCustomerRequest,
    success: AdminCustomerCodeCreationLookup,
    error: AdminDiscountsUnavailable,
  }),
  Rpc.make("AdminDiscounts.customerVoucherCreation", {
    payload: AdminDiscountCustomerRequest,
    success: AdminCustomerVoucherCreationLookup,
    error: AdminDiscountsUnavailable,
  }),
  Rpc.make("AdminDiscounts.customerSections", {
    payload: AdminDiscountCustomerRequest,
    success: AdminCustomerDiscountSections,
    error: AdminDiscountsUnavailable,
  }),
  Rpc.make("AdminDiscounts.mutate", {
    payload: AdminDiscountMutationRequest,
    success: Mutation(AdministrationDiscountMutationResult),
    error: Schema.Union([
      AdminDiscountsUnavailable,
      AdminDiscountMutationRefused,
    ]),
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext) {}
