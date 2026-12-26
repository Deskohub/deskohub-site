import { Temporal } from "@js-temporal/polyfill";
import { Effect, Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { AdminCustomerProfileView } from "./admin-customers";
import { Mutation } from "./cache-tags";
import { CallerContext, RequireAdministrator } from "./caller";

// The admin API package's root pulls i18n and server modules into the RPC
// bundle, so the discount mutation contract is restated here under the same
// brands and checks. admin-discounts.test.ts keeps it in step with the API.

const AdministrationWorkspaceReservationId = Schema.NonEmptyString.pipe(
  Schema.brand("WorkspaceReservationId")
).annotate({
  identifier: "WorkspaceReservationId",
  description: "Opaque identifier for a persisted Workspace reservation.",
});

const AdministrationPaymentAttemptId = Schema.NonEmptyString.pipe(
  Schema.brand("PaymentAttemptId")
).annotate({
  identifier: "PaymentAttemptId",
  description: "Opaque identifier for a persisted payment attempt.",
});

const AdministrationDotyposCustomerId = Schema.NonEmptyString.pipe(
  Schema.brand("DotyposCustomerId")
).annotate({
  identifier: "DotyposCustomerId",
  description: "Opaque customer identifier assigned by Dotypos.",
});

const AdministrationDotyposDiscountGroupId = Schema.NonEmptyString.pipe(
  Schema.brand("DotyposDiscountGroupId")
).annotate({
  identifier: "DotyposDiscountGroupId",
  description: "Opaque discount-group identifier assigned by Dotypos.",
});

const AdministrationDiscountCodeClaimId = Schema.NonEmptyString.pipe(
  Schema.brand("DiscountCodeClaimId")
).annotate({
  identifier: "DiscountCodeClaimId",
  description: "Opaque identifier for a discount-code claim lifecycle.",
});

const AdministrationStoredDiscountId = Schema.String.check(
  Schema.isPattern(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  )
)
  .pipe(Schema.brand("DiscountId"))
  .pipe(Schema.brand("StoredDiscountId"))
  .annotate({ identifier: "StoredDiscountId" });

const AdministrationDiscountCodeId = Schema.NonEmptyString.pipe(
  Schema.brand("DiscountCodeId")
).annotate({ identifier: "DiscountCodeId" });

const AdministrationVoucherId = Schema.NonEmptyString.pipe(
  Schema.brand("VoucherId")
).annotate({ identifier: "VoucherId" });

const AdministrationVoucherClaimId = Schema.NonEmptyString.pipe(
  Schema.brand("VoucherClaimId")
).annotate({ identifier: "VoucherClaimId" });

const AdministrationMoney = Schema.Struct({
  value: Schema.Number,
  exponent: Schema.Number,
  currency: Schema.String,
});

const AdministrationInstant = Schema.String.check(
  Schema.makeFilter((value) => {
    try {
      Temporal.Instant.from(value);
      return true;
    } catch {
      return false;
    }
  })
)
  .pipe(Schema.brand("Instant"))
  .annotate({ identifier: "Instant" });

const AdministrationServiceDate = Schema.String.check(
  Schema.makeFilter(
    (value: string) => {
      try {
        return Temporal.PlainDate.from(value).toString() === value;
      } catch {
        return false;
      }
    },
    { description: "A calendar date in YYYY-MM-DD format." }
  )
).annotate({ format: "date" });

const AdministrationWorkspaceProductTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("cowork"),
    tier: Schema.optional(Schema.Literals(["open-space", "reserved-desk"])),
  }),
  Schema.Struct({ kind: Schema.Literal("meeting-room") }),
  Schema.Struct({ kind: Schema.Literal("office") }),
  Schema.Struct({ kind: Schema.Literal("table") }),
]);

const administrationDiscountAdjustmentInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("percentage"),
    basisPoints: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("fixed"),
    amount: AdministrationMoney,
  }),
]).check(
  Schema.makeFilter((adjustment) => {
    if (adjustment.kind === "percentage") {
      return (
        Number.isInteger(adjustment.basisPoints) &&
        adjustment.basisPoints >= 1 &&
        adjustment.basisPoints <= 10_000
      );
    }
    return (
      Number.isInteger(adjustment.amount.value) &&
      adjustment.amount.value > 0 &&
      adjustment.amount.exponent === 2 &&
      (adjustment.amount.currency === "CZK" ||
        adjustment.amount.currency === "EUR")
    );
  })
);

const AdministrationCanonicalPromotionCode = Schema.String.check(
  Schema.isPattern(/^[A-Z0-9][A-Z0-9_-]{2,63}$/)
)
  .pipe(Schema.brand("CanonicalPromotionCode"))
  .annotate({ identifier: "CanonicalPromotionCode" });

const administrationDiscountLabel = Schema.Trim.check(Schema.isNonEmpty());

const administrationDiscountProducts = Schema.NonEmptyArray(
  AdministrationWorkspaceProductTarget
).check(
  Schema.makeFilter((products) => {
    const keys = products.map((product) =>
      product.kind === "cowork" && product.tier !== undefined
        ? `cowork:${product.tier}`
        : product.kind
    );
    return (
      new Set(keys).size === keys.length &&
      !(
        keys.includes("cowork") && keys.some((key) => key.startsWith("cowork:"))
      )
    );
  })
);

const AdministrationDiscountDefinitionInput = Schema.Struct({
  labels: Schema.Struct({
    "cs-CZ": administrationDiscountLabel,
    "en-US": administrationDiscountLabel,
  }),
  adjustment: administrationDiscountAdjustmentInput,
  products: administrationDiscountProducts,
});

const AdministrationDiscountUpdateInput = Schema.Struct({
  id: AdministrationStoredDiscountId,
  ...AdministrationDiscountDefinitionInput.fields,
});

const administrationDiscountCodeWindow = Schema.makeFilter<{
  readonly validFrom: string | null;
  readonly validUntil: string | null;
}>(
  ({ validFrom, validUntil }) =>
    validFrom === null ||
    validUntil === null ||
    Temporal.Instant.compare(
      Temporal.Instant.from(validUntil),
      Temporal.Instant.from(validFrom)
    ) > 0
);

const administrationServiceDateWindow = Schema.makeFilter<{
  readonly serviceDateFrom?: string | null;
  readonly serviceDateUntil?: string | null;
}>(({ serviceDateFrom, serviceDateUntil }) => {
  if (serviceDateFrom === undefined || serviceDateUntil === undefined) {
    return (
      serviceDateFrom === serviceDateUntil ||
      "serviceDateFrom and serviceDateUntil must be sent together"
    );
  }
  if (serviceDateFrom === null || serviceDateUntil === null) {
    return (
      serviceDateFrom === serviceDateUntil ||
      "serviceDateFrom and serviceDateUntil must both be dates or both be null"
    );
  }
  return (
    Temporal.PlainDate.compare(
      Temporal.PlainDate.from(serviceDateUntil),
      Temporal.PlainDate.from(serviceDateFrom)
    ) >= 0 || "serviceDateUntil must not be before serviceDateFrom"
  );
});

const administrationServiceDate = (description: string) =>
  Schema.optional(
    Schema.NullOr(AdministrationServiceDate).annotate({ description })
  );

const AdministrationDiscountCodeConfigurationInput = Schema.Struct({
  code: AdministrationCanonicalPromotionCode,
  enabled: Schema.Boolean,
  validFrom: Schema.NullOr(AdministrationInstant),
  validUntil: Schema.NullOr(AdministrationInstant),
  maxUses: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  maxUsesPerCustomer: Schema.optional(
    Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))
  ),
  serviceDateFrom: administrationServiceDate(
    "First reservation start date (Prague) the code applies to. Send it with serviceDateUntil; omit both to keep the code's dates, or send both as null to remove them."
  ),
  serviceDateUntil: administrationServiceDate(
    "Last reservation start date (Prague) the code applies to. Send it with serviceDateFrom; omit both to keep the code's dates, or send both as null to remove them."
  ),
}).check(administrationDiscountCodeWindow, administrationServiceDateWindow);

const administrationVoucherCredit = AdministrationMoney.check(
  Schema.makeFilter(
    (credit) =>
      Number.isInteger(credit.value) &&
      credit.value > 0 &&
      credit.exponent === 2 &&
      (credit.currency === "CZK" || credit.currency === "EUR")
  )
);

const AdministrationDiscountCodeCreateInput = Schema.Struct({
  code: AdministrationDiscountCodeConfigurationInput,
  discount: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("existing"),
      discountId: AdministrationStoredDiscountId,
    }),
    Schema.Struct({
      kind: Schema.Literal("new"),
      discount: AdministrationDiscountDefinitionInput,
    }),
  ]),
});

const AdministrationDiscountCodeUpdateInput = Schema.Struct({
  id: AdministrationDiscountCodeId,
  discountId: AdministrationStoredDiscountId,
  ...AdministrationDiscountCodeConfigurationInput.fields,
}).check(administrationDiscountCodeWindow, administrationServiceDateWindow);

const AdministrationVoucherConfigurationInput = Schema.Struct({
  code: AdministrationCanonicalPromotionCode,
  enabled: Schema.Boolean,
  validFrom: Schema.NullOr(AdministrationInstant),
  validUntil: Schema.NullOr(AdministrationInstant),
  credit: administrationVoucherCredit,
}).check(administrationDiscountCodeWindow);

const AdministrationCustomerVoucherCreateInput = Schema.Struct({
  customerId: AdministrationDotyposCustomerId,
  ...AdministrationVoucherConfigurationInput.fields,
}).check(administrationDiscountCodeWindow);

const AdministrationVoucherUpdateInput = Schema.Struct({
  id: AdministrationVoucherId,
  ...AdministrationVoucherConfigurationInput.fields,
}).check(administrationDiscountCodeWindow);

const AdministrationDiscountMutation = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("create-discount"),
    discount: AdministrationDiscountDefinitionInput,
  }),
  Schema.Struct({
    kind: Schema.Literal("update-discount"),
    discount: AdministrationDiscountUpdateInput,
  }),
  Schema.Struct({
    kind: Schema.Literal("delete-discount"),
    id: AdministrationStoredDiscountId,
  }),
  Schema.Struct({
    kind: Schema.Literal("create-code"),
    ...AdministrationDiscountCodeCreateInput.fields,
  }),
  Schema.Struct({
    kind: Schema.Literal("create-customer-code"),
    customerId: AdministrationDotyposCustomerId,
    ...AdministrationDiscountCodeCreateInput.fields,
  }),
  Schema.Struct({
    kind: Schema.Literal("update-code"),
    code: AdministrationDiscountCodeUpdateInput,
  }),
  Schema.Struct({
    kind: Schema.Literal("delete-code"),
    id: AdministrationDiscountCodeId,
  }),
  Schema.Struct({
    kind: Schema.Literal("add-code-customer"),
    codeId: AdministrationDiscountCodeId,
    customerId: AdministrationDotyposCustomerId,
  }),
  Schema.Struct({
    kind: Schema.Literal("remove-code-customer"),
    codeId: AdministrationDiscountCodeId,
    customerId: AdministrationDotyposCustomerId,
  }),
  Schema.Struct({
    kind: Schema.Literal("make-code-unrestricted"),
    codeId: AdministrationDiscountCodeId,
  }),
  Schema.Struct({
    kind: Schema.Literal("create-voucher"),
    voucher: AdministrationVoucherConfigurationInput,
  }),
  Schema.Struct({
    kind: Schema.Literal("create-customer-voucher"),
    voucher: AdministrationCustomerVoucherCreateInput,
  }),
  Schema.Struct({
    kind: Schema.Literal("update-voucher"),
    voucher: AdministrationVoucherUpdateInput,
  }),
  Schema.Struct({
    kind: Schema.Literal("delete-voucher"),
    id: AdministrationVoucherId,
  }),
  Schema.Struct({
    kind: Schema.Literal("add-voucher-customer"),
    voucherId: AdministrationVoucherId,
    customerId: AdministrationDotyposCustomerId,
  }),
  Schema.Struct({
    kind: Schema.Literal("remove-voucher-customer"),
    voucherId: AdministrationVoucherId,
    customerId: AdministrationDotyposCustomerId,
  }),
  Schema.Struct({
    kind: Schema.Literal("make-voucher-unrestricted"),
    voucherId: AdministrationVoucherId,
  }),
  Schema.Struct({
    kind: Schema.Literal("set-customer-discount-group"),
    customerId: AdministrationDotyposCustomerId,
    discountGroupId: Schema.NullOr(AdministrationDotyposDiscountGroupId),
  }),
]);

export const AdminDiscountMutationResult = Schema.Struct({
  kind: Schema.Literals(
    AdministrationDiscountMutation.members.map(
      (member) => member.fields.kind.literal
    )
  ),
  createdDiscountId: Schema.NullOr(AdministrationStoredDiscountId),
  createdCodeId: Schema.NullOr(AdministrationDiscountCodeId),
  createdVoucherId: Schema.NullOr(AdministrationVoucherId).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
});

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
  /** An all-day event's last day, or a timed one's end date-time. */
  end: Schema.String,
  status: Schema.String,
  eventUrl: Schema.String,
  association: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("associated"),
      discountId: AdministrationStoredDiscountId,
      discountLabel: Schema.String,
      /** Customers never get the sale, because the event can't be read as one. */
      withheldFromCustomers: Schema.optionalKey(Schema.Boolean),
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
    success: Mutation(AdminDiscountMutationResult),
    error: Schema.Union([
      AdminDiscountsUnavailable,
      AdminDiscountMutationRefused,
    ]),
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext) {}
