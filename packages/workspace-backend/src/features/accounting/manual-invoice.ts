import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { makeBillingIdentitySchemas } from "@deskohub/workspace-domain/features/accounting/billing-identity-schema";
import {
  invoiceIdSchema,
  invoiceVariableSymbolSchema,
  type manualInvoiceLineSchema,
  manualInvoiceProvenanceSchema,
} from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { makeReservationContactSchemas } from "@deskohub/workspace-domain/features/reservation/reservation-contact";
import {
  findWorkspaceCurrencyDefinition,
  type WorkspaceCurrencyCode,
  workspaceCurrencyCodeSchema,
  workspaceCurrencyDefinitions,
} from "@deskohub/workspace-domain/shared/money/currencies";
import {
  type WorkspacePaymentAccount,
  workspaceSiteConstants,
} from "@deskohub/workspace-domain/shared/utils/site-constants";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { BigDecimal, Data, Effect, Schema } from "effect";

const manualInvoiceLineInputSchema = Schema.Struct({
  description: Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(1000)),
  price: Schema.Trim.check(Schema.isPattern(/^[+-]?\d+(?:\.\d+)?$/)),
});
export type ManualInvoiceLineInput = typeof manualInvoiceLineInputSchema.Type;

const manualInvoicePaymentSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("due"),
    date: plainDateStringSchema,
  }),
  Schema.Struct({
    status: Schema.Literal("paid"),
    date: plainDateStringSchema,
  }),
]);
export type ManualInvoicePayment = typeof manualInvoicePaymentSchema.Type;

const defaultBuyerSchema = makeBillingIdentitySchemas().invoiceBuyerSchema;
const defaultDeliveryEmailSchema = makeReservationContactSchemas().email;

/**
 * The manual invoice an administrator submits. The buyer and delivery email
 * schemas carry the validation messages the caller shows; the repository
 * decodes with the unlocalized defaults because it reports one generic error.
 */
export const makeManualInvoiceInputSchema = (
  fields: {
    readonly buyer: typeof defaultBuyerSchema;
    readonly deliveryEmail: typeof defaultDeliveryEmailSchema;
  } = { buyer: defaultBuyerSchema, deliveryEmail: defaultDeliveryEmailSchema }
) =>
  Schema.Struct({
    invoiceId: invoiceIdSchema,
    dotyposCustomerId: DotyposCustomerIdSchema,
    buyer: fields.buyer,
    deliveryEmail: fields.deliveryEmail,
    locale: Schema.Literals(supportedLocales),
    serviceDate: plainDateStringSchema,
    payment: manualInvoicePaymentSchema,
    currency: workspaceCurrencyCodeSchema,
    variableSymbol: Schema.optional(invoiceVariableSymbolSchema),
    lines: Schema.Array(manualInvoiceLineInputSchema).check(
      Schema.isMinLength(1)
    ),
    provenance: manualInvoiceProvenanceSchema,
  });

export const manualInvoiceInputSchema = makeManualInvoiceInputSchema();
export type ManualInvoiceInput = typeof manualInvoiceInputSchema.Type;

type ManualInvoiceLine = typeof manualInvoiceLineSchema.Type;

export class ManualInvoiceValidationError extends Data.TaggedError(
  "ManualInvoiceValidationError"
)<{ readonly message: string }> {}

export interface NormalizedManualInvoiceInput
  extends Omit<ManualInvoiceInput, "lines"> {
  readonly lines: readonly ManualInvoiceLine[];
  readonly total: string;
}

export const normalizeManualInvoiceInput = Effect.fn(
  "normalizeManualInvoiceInput"
)(function* (input: ManualInvoiceInput) {
  const normalized = yield* normalizeManualInvoiceLines({
    currency: input.currency,
    lines: input.lines,
  });

  return {
    ...input,
    deliveryEmail: input.deliveryEmail.trim(),
    ...normalized,
  } satisfies NormalizedManualInvoiceInput;
});

export const normalizeManualInvoiceLines = Effect.fn(
  "normalizeManualInvoiceLines"
)(function* (input: {
  readonly currency: WorkspaceCurrencyCode;
  readonly lines: readonly ManualInvoiceLineInput[];
}) {
  const currency = findWorkspaceCurrencyDefinition(input.currency);
  if (!currency) {
    return yield* new ManualInvoiceValidationError({
      message: "Invoice currency is unsupported.",
    });
  }

  const amounts: BigDecimal.BigDecimal[] = [];
  const lines: ManualInvoiceLine[] = [];
  for (const line of input.lines) {
    const amount = BigDecimal.normalize(
      BigDecimal.fromStringUnsafe(line.price)
    );
    if (amount.scale > currency.exponent) {
      return yield* new ManualInvoiceValidationError({
        message: `${currency.code} prices support at most ${currency.exponent} decimal places.`,
      });
    }
    amounts.push(amount);
    lines.push({
      description: line.description.trim(),
      price: BigDecimal.format(amount),
    });
  }

  return {
    lines,
    total: BigDecimal.format(BigDecimal.sumAll(amounts)),
  };
});

const invoicePaymentAccounts: Partial<
  Readonly<Record<WorkspaceCurrencyCode, WorkspacePaymentAccount>>
> = workspaceSiteConstants.company.paymentAccounts;

export const findInvoicePaymentAccount = (currency: WorkspaceCurrencyCode) =>
  invoicePaymentAccounts[currency];

export const invoiceEnabledCurrencyDefinitions =
  workspaceCurrencyDefinitions.filter(({ code }) =>
    findInvoicePaymentAccount(code)
  );

export const isInvoiceCurrencyPayable = (currency: WorkspaceCurrencyCode) =>
  invoiceEnabledCurrencyDefinitions.some(({ code }) => code === currency);
