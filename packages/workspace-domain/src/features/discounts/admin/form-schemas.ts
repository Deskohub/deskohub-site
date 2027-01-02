import * as m from "@deskohub/i18n/administration/paraglide/messages";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { BigDecimal, Schema } from "effect";
import { workspaceCurrencyDefinitions } from "../../../shared/money/currencies";
import { plainDateStringSchema } from "../../../shared/utils/temporal";
import { findMoneyEntryProblem } from "../../administration/money-entry-message";
import {
  findWorkspaceProductTargetsIssue,
  type WorkspaceProductTargetKey,
} from "../product-target";
import {
  discountProductTargetKeys,
  toDiscountProductTargets,
} from "./product-target-options";

const promotionAmountExponent = Math.max(
  ...workspaceCurrencyDefinitions.map(({ exponent }) => exponent)
);

/**
 * Voucher credit and fixed discounts, in whole currency units. The database
 * keeps their minor units in a 32-bit integer.
 */
const promotionAmountLimits = {
  exponent: promotionAmountExponent,
  minimum: BigDecimal.make(1n, promotionAmountExponent),
  maximum: BigDecimal.make(2_147_483_647n, promotionAmountExponent),
};

const promotionAmountField = (locale: Locale) =>
  Schema.String.check(
    Schema.makeFilter(
      (value) =>
        findMoneyEntryProblem(value, promotionAmountLimits, locale) ?? true
    )
  );

const optionalCountField = (locale: Locale) =>
  Schema.String.check(
    Schema.makeFilter(
      (value) =>
        value === "" ||
        (Number.isSafeInteger(Number(value)) && Number(value) >= 1),
      { message: m.discountsValidationUsesWhole({}, { locale }) }
    )
  );

const optionalLocalDateTimeField = (locale: Locale) =>
  Schema.String.check(
    Schema.makeFilter(
      (value) =>
        value === "" || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value),
      { message: m.discountsValidationDateTime({}, { locale }) }
    )
  );

const isServiceDate = Schema.is(plainDateStringSchema);

const optionalServiceDateField = (locale: Locale) =>
  Schema.String.check(
    Schema.makeFilter((value) => value === "" || isServiceDate(value), {
      message: m.discountsValidationServiceDate({}, { locale }),
    })
  );

type ServiceDateFormValues = {
  readonly serviceDateFrom: string;
  readonly serviceDateUntil: string;
};

/**
 * A code's reservation dates are both empty or both set, and the last one
 * isn't before the first.
 */
const serviceDateWindowFilters = (locale: Locale) =>
  [
    Schema.makeFilter<ServiceDateFormValues>(
      ({ serviceDateFrom, serviceDateUntil }) =>
        (serviceDateFrom === "") === (serviceDateUntil === "") || {
          path: [
            serviceDateFrom === "" ? "serviceDateFrom" : "serviceDateUntil",
          ],
          issue: m.discountsValidationServiceDatesPair({}, { locale }),
        }
    ),
    Schema.makeFilter<ServiceDateFormValues>(
      ({ serviceDateFrom, serviceDateUntil }) =>
        !isServiceDate(serviceDateFrom) ||
        !isServiceDate(serviceDateUntil) ||
        Temporal.PlainDate.compare(serviceDateUntil, serviceDateFrom) >= 0 || {
          path: ["serviceDateUntil"],
          issue: m.discountsValidationServiceDatesOrder({}, { locale }),
        }
    ),
  ] as const;

const codeField = (locale: Locale) =>
  Schema.String.check(
    Schema.isNonEmpty({
      message: m.discountsValidationCodeRequired({}, { locale }),
    }),
    Schema.makeFilter(
      (value) => {
        const normalized = value.trim();
        return normalized.length >= 3 && normalized.length <= 64;
      },
      { message: m.discountsValidationCodeLength({}, { locale }) }
    )
  );

const currencyField = (locale: Locale) =>
  Schema.String.check(
    Schema.isNonEmpty({
      message: m.discountsValidationCurrencyRequired({}, { locale }),
    })
  );

const discountIdField = (locale: Locale) =>
  Schema.String.check(
    Schema.isNonEmpty({
      message: m.discountsValidationDiscountRequired({}, { locale }),
    })
  );

type DiscountDefinitionCheckValues = {
  readonly adjustmentKind: "percentage" | "fixed";
  readonly labelEn: string;
  readonly labelCs: string;
  readonly percentage: string;
  readonly fixedAmountValue: string;
  readonly fixedAmountCurrency: string;
  readonly products: readonly WorkspaceProductTargetKey[];
};

// The inactive adjustment branch keeps its permissive string value, so only
// the checks for the active branch (and, for creation forms, only when the
// "new discount" branch applies) produce issues. Every check is its own
// filter so all failing fields report their message at once.
const definitionFilters = <Values extends DiscountDefinitionCheckValues>(
  locale: Locale,
  applies: (values: Values) => boolean
) =>
  [
    Schema.makeFilter<Values>(
      (values) =>
        !applies(values) ||
        values.labelEn.trim().length > 0 || {
          path: ["labelEn"],
          issue: m.discountsValidationEnglishLabelRequired({}, { locale }),
        }
    ),
    Schema.makeFilter<Values>(
      (values) =>
        !applies(values) ||
        values.labelCs.trim().length > 0 || {
          path: ["labelCs"],
          issue: m.discountsValidationCzechLabelRequired({}, { locale }),
        }
    ),
    Schema.makeFilter<Values>(
      (values) =>
        !applies(values) ||
        values.adjustmentKind !== "percentage" ||
        values.percentage.length > 0 || {
          path: ["percentage"],
          issue: m.discountsValidationPercentageRequired({}, { locale }),
        }
    ),
    Schema.makeFilter<Values>((values) => {
      if (!applies(values) || values.adjustmentKind !== "percentage")
        return true;
      const parsed = Number(values.percentage);
      return (
        (Number.isFinite(parsed) && parsed >= 0.01 && parsed <= 100) || {
          path: ["percentage"],
          issue: m.discountsValidationPercentageRange({}, { locale }),
        }
      );
    }),
    Schema.makeFilter<Values>((values) => {
      if (!applies(values) || values.adjustmentKind !== "fixed") return true;
      const issue = findMoneyEntryProblem(
        values.fixedAmountValue,
        promotionAmountLimits,
        locale
      );
      return issue === undefined || { path: ["fixedAmountValue"], issue };
    }),
    Schema.makeFilter<Values>(
      (values) =>
        !applies(values) ||
        values.adjustmentKind !== "fixed" ||
        values.fixedAmountCurrency.length > 0 || {
          path: ["fixedAmountCurrency"],
          issue: m.discountsValidationCurrencyRequired({}, { locale }),
        }
    ),
    Schema.makeFilter<Values>(
      (values) =>
        !applies(values) ||
        findWorkspaceProductTargetsIssue(
          toDiscountProductTargets(values.products)
        ) === undefined || {
          path: ["products"],
          issue: m.discountsValidationProductTargets({}, { locale }),
        }
    ),
  ] as const;

// Fields stay permissive strings so the form-value shape is stable while a
// different adjustment kind or discount branch is selected.
const permissiveDiscountDefinitionFields = {
  labelEn: Schema.String,
  labelCs: Schema.String,
  adjustmentKind: Schema.Union([
    Schema.Literal("percentage"),
    Schema.Literal("fixed"),
  ]),
  percentage: Schema.String,
  fixedAmountValue: Schema.String,
  fixedAmountCurrency: Schema.String,
  products: Schema.Array(Schema.Literals(discountProductTargetKeys)),
};

const discountCodeConfigurationFields = (locale: Locale) => ({
  code: codeField(locale),
  enabled: Schema.Boolean,
  validFrom: optionalLocalDateTimeField(locale),
  validUntil: optionalLocalDateTimeField(locale),
  maxUses: optionalCountField(locale),
  maxUsesPerCustomer: optionalCountField(locale),
  serviceDateFrom: optionalServiceDateField(locale),
  serviceDateUntil: optionalServiceDateField(locale),
});

export const createDiscountDefinitionFormSchema = (locale: Locale) =>
  Schema.Struct(permissiveDiscountDefinitionFields).check(
    ...definitionFilters<DiscountDefinitionCheckValues>(locale, () => true)
  );

const createDiscountCodeConfigurationFormSchema = (locale: Locale) =>
  Schema.Struct(discountCodeConfigurationFields(locale)).check(
    ...serviceDateWindowFilters(locale)
  );

export const createDiscountCodeFormSchema = (locale: Locale) =>
  Schema.Struct({
    discountId: discountIdField(locale),
    ...discountCodeConfigurationFields(locale),
  }).check(...serviceDateWindowFilters(locale));

export const createVoucherFormSchema = (locale: Locale) => {
  const { code, enabled, validFrom, validUntil } =
    discountCodeConfigurationFields(locale);
  return Schema.Struct({
    voucherValue: promotionAmountField(locale),
    voucherCurrency: currencyField(locale),
    code,
    enabled,
    validFrom,
    validUntil,
  });
};

type DiscountCodeCreationFormCheckInput = DiscountDefinitionCheckValues & {
  readonly discountKind: "existing" | "new";
  readonly discountId: string;
};

export const createDiscountCodeCreationFormSchema = (locale: Locale) =>
  Schema.Struct({
    discountKind: Schema.Union([
      Schema.Literal("existing"),
      Schema.Literal("new"),
    ]),
    discountId: Schema.String,
    ...permissiveDiscountDefinitionFields,
    ...discountCodeConfigurationFields(locale),
  }).check(
    Schema.makeFilter<DiscountCodeCreationFormCheckInput>(
      (values) =>
        values.discountKind !== "existing" ||
        values.discountId.trim().length > 0 || {
          path: ["discountId"],
          issue: m.discountsValidationDiscountRequired({}, { locale }),
        }
    ),
    // Definition, label, and adjustment checks only apply while creating a
    // new discount; the existing-discount branch pairs the code with an
    // already valid discount.
    ...definitionFilters<DiscountCodeCreationFormCheckInput>(
      locale,
      (values) => values.discountKind === "new"
    ),
    ...serviceDateWindowFilters(locale)
  );

export const createCustomerCodeAudienceFormSchema = (locale: Locale) =>
  Schema.Struct({
    customerId: Schema.String.check(
      Schema.isNonEmpty({
        message: m.discountsValidationCustomerIdRequired({}, { locale }),
      })
    ),
  });

export const customerDiscountGroupFormSchema = Schema.Struct({
  discountGroupId: Schema.String,
});

export type DiscountDefinitionFormValues = ReturnType<
  typeof createDiscountDefinitionFormSchema
>["Type"];
export type DiscountCodeConfigurationFormValues = ReturnType<
  typeof createDiscountCodeConfigurationFormSchema
>["Type"];
export type DiscountCodeFormValues = ReturnType<
  typeof createDiscountCodeFormSchema
>["Type"];
export type VoucherFormValues = ReturnType<
  typeof createVoucherFormSchema
>["Type"];
export type DiscountCodeCreationFormValues = ReturnType<
  typeof createDiscountCodeCreationFormSchema
>["Type"];
