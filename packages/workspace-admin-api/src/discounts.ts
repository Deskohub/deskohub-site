import { Temporal } from "@js-temporal/polyfill";
import { Effect, Schema } from "effect";
import { administrationCalendarDate } from "./calendar-date";
import {
  AdministrationDiscountCodeId,
  AdministrationDotyposCustomerId,
  AdministrationDotyposDiscountGroupId,
  AdministrationGoogleCalendarEventId,
  AdministrationGoogleCalendarICalUid,
  AdministrationStoredDiscountId,
  AdministrationVoucherId,
} from "./identifiers";
import { AdministrationInstant } from "./instant";
import { AdministrationMoney } from "./money";

export const AdministrationDiscountGroup = Schema.Struct({
  id: AdministrationDotyposDiscountGroupId,
  name: Schema.String,
  basisPoints: Schema.Number,
});
export type AdministrationDiscountGroup =
  typeof AdministrationDiscountGroup.Type;

/** A Prague calendar date a discount code's service dates name. */
export const AdministrationServiceDate = administrationCalendarDate;
export type AdministrationServiceDate = typeof AdministrationServiceDate.Type;

export const administrationCoworkTargetTiers = [
  "open-space",
  "reserved-desk",
] as const;

/** A cowork target without a tier covers every cowork tier. */
export const AdministrationWorkspaceProductTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("cowork"),
    tier: Schema.optional(Schema.Literals(administrationCoworkTargetTiers)),
  }),
  Schema.Struct({ kind: Schema.Literal("meeting-room") }),
  Schema.Struct({ kind: Schema.Literal("office") }),
  Schema.Struct({ kind: Schema.Literal("table") }),
]);
export type AdministrationWorkspaceProductTarget =
  typeof AdministrationWorkspaceProductTarget.Type;

export const AdministrationDiscountAdjustment = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("percentage"),
    basisPoints: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("fixed"),
    amount: AdministrationMoney,
  }),
]);
export type AdministrationDiscountAdjustment =
  typeof AdministrationDiscountAdjustment.Type;

export const AdministrationCanonicalPromotionCode = Schema.String.check(
  Schema.isPattern(/^[A-Z0-9][A-Z0-9_-]{2,63}$/)
)
  .pipe(Schema.brand("CanonicalPromotionCode"))
  .annotate({ identifier: "CanonicalPromotionCode" });
export type AdministrationCanonicalPromotionCode =
  typeof AdministrationCanonicalPromotionCode.Type;

/** A stored discount's customer-facing name in each language. */
export const AdministrationStoredDiscountLabels = Schema.Struct({
  "en-US": Schema.String,
  "cs-CZ": Schema.String,
});

const administrationDiscountLabel = Schema.Trim.check(Schema.isNonEmpty());

export const AdministrationDiscountLabels = Schema.Struct({
  "cs-CZ": administrationDiscountLabel,
  "en-US": administrationDiscountLabel,
});
export type AdministrationDiscountLabels =
  typeof AdministrationDiscountLabels.Type;

const administrationDiscountAdjustmentInput =
  AdministrationDiscountAdjustment.check(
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

export const AdministrationDiscountDefinitionInput = Schema.Struct({
  labels: AdministrationDiscountLabels,
  adjustment: administrationDiscountAdjustmentInput,
  products: administrationDiscountProducts,
});
export type AdministrationDiscountDefinitionInput =
  typeof AdministrationDiscountDefinitionInput.Type;

export const AdministrationDiscountUpdateInput = Schema.Struct({
  id: AdministrationStoredDiscountId,
  ...AdministrationDiscountDefinitionInput.fields,
});
export type AdministrationDiscountUpdateInput =
  typeof AdministrationDiscountUpdateInput.Type;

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

/**
 * A code's service dates arrive as a pair: both omitted (a new code has none,
 * an update keeps the stored ones), both null (none), or two calendar dates
 * where the last isn't before the first.
 */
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

export const AdministrationDiscountCodeConfigurationInput = Schema.Struct({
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
export type AdministrationDiscountCodeConfigurationInput =
  typeof AdministrationDiscountCodeConfigurationInput.Type;

export const AdministrationExistingDiscountCodeCreateInput = Schema.Struct({
  discountId: AdministrationStoredDiscountId,
  ...AdministrationDiscountCodeConfigurationInput.fields,
}).check(administrationDiscountCodeWindow, administrationServiceDateWindow);
export type AdministrationExistingDiscountCodeCreateInput =
  typeof AdministrationExistingDiscountCodeCreateInput.Type;

const administrationVoucherCredit = AdministrationMoney.check(
  Schema.makeFilter(
    (credit) =>
      Number.isInteger(credit.value) &&
      credit.value > 0 &&
      credit.exponent === 2 &&
      (credit.currency === "CZK" || credit.currency === "EUR")
  )
);

const AdministrationDiscountSelection = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("existing"),
    discountId: AdministrationStoredDiscountId,
  }),
  Schema.Struct({
    kind: Schema.Literal("new"),
    discount: AdministrationDiscountDefinitionInput,
  }),
]);

export const AdministrationDiscountCodeCreateInput = Schema.Struct({
  code: AdministrationDiscountCodeConfigurationInput,
  discount: AdministrationDiscountSelection,
});
export type AdministrationDiscountCodeCreateInput =
  typeof AdministrationDiscountCodeCreateInput.Type;

export const AdministrationCustomerDiscountCodeCreateInput = Schema.Struct({
  customerId: AdministrationDotyposCustomerId,
  ...AdministrationDiscountCodeCreateInput.fields,
});
export type AdministrationCustomerDiscountCodeCreateInput =
  typeof AdministrationCustomerDiscountCodeCreateInput.Type;

export const AdministrationDiscountCodeUpdateInput = Schema.Struct({
  id: AdministrationDiscountCodeId,
  discountId: AdministrationStoredDiscountId,
  ...AdministrationDiscountCodeConfigurationInput.fields,
}).check(administrationDiscountCodeWindow, administrationServiceDateWindow);
export type AdministrationDiscountCodeUpdateInput =
  typeof AdministrationDiscountCodeUpdateInput.Type;

export const AdministrationVoucherConfigurationInput = Schema.Struct({
  code: AdministrationCanonicalPromotionCode,
  enabled: Schema.Boolean,
  validFrom: Schema.NullOr(AdministrationInstant),
  validUntil: Schema.NullOr(AdministrationInstant),
  credit: administrationVoucherCredit,
}).check(administrationDiscountCodeWindow);
export type AdministrationVoucherConfigurationInput =
  typeof AdministrationVoucherConfigurationInput.Type;

export const AdministrationVoucherCreateInput =
  AdministrationVoucherConfigurationInput;
export type AdministrationVoucherCreateInput =
  typeof AdministrationVoucherCreateInput.Type;

export const AdministrationCustomerVoucherCreateInput = Schema.Struct({
  customerId: AdministrationDotyposCustomerId,
  ...AdministrationVoucherConfigurationInput.fields,
}).check(administrationDiscountCodeWindow);
export type AdministrationCustomerVoucherCreateInput =
  typeof AdministrationCustomerVoucherCreateInput.Type;

export const AdministrationVoucherUpdateInput = Schema.Struct({
  id: AdministrationVoucherId,
  ...AdministrationVoucherConfigurationInput.fields,
}).check(administrationDiscountCodeWindow);
export type AdministrationVoucherUpdateInput =
  typeof AdministrationVoucherUpdateInput.Type;

export const ADMINISTRATION_DISCOUNT_MUTATION_KINDS = [
  "create-discount",
  "update-discount",
  "delete-discount",
  "create-code",
  "create-customer-code",
  "update-code",
  "delete-code",
  "add-code-customer",
  "remove-code-customer",
  "make-code-unrestricted",
  "create-voucher",
  "create-customer-voucher",
  "update-voucher",
  "delete-voucher",
  "add-voucher-customer",
  "remove-voucher-customer",
  "make-voucher-unrestricted",
  "set-customer-discount-group",
] as const;

export const AdministrationDiscountMutation = Schema.Union([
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
    ...AdministrationCustomerDiscountCodeCreateInput.fields,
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
    voucher: AdministrationVoucherCreateInput,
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
export type AdministrationDiscountMutation =
  typeof AdministrationDiscountMutation.Type;

export const AdministrationDiscountMutationResult = Schema.Struct({
  kind: Schema.Literals(ADMINISTRATION_DISCOUNT_MUTATION_KINDS),
  createdDiscountId: Schema.NullOr(AdministrationStoredDiscountId),
  createdCodeId: Schema.NullOr(AdministrationDiscountCodeId),
  createdVoucherId: Schema.NullOr(AdministrationVoucherId).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
});
export type AdministrationDiscountMutationResult =
  typeof AdministrationDiscountMutationResult.Type;

export const AdministrationCalendarSale = Schema.Struct({
  eventReference: Schema.optional(
    Schema.Union([
      AdministrationGoogleCalendarEventId,
      AdministrationGoogleCalendarICalUid,
    ])
  ),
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
export type AdministrationCalendarSale = typeof AdministrationCalendarSale.Type;

/** How far a discount code's or voucher's use by one payment got. */
export const AdministrationPromotionClaimState = Schema.Literals([
  "reserved",
  "redeemed",
  "released",
]);
