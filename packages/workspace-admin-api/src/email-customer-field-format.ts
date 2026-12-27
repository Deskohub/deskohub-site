import { Predicate, Schema } from "effect";
import type { EmailCustomerSelection } from "./email-customer-selection";
import type { AdministrationCustomerDetail } from "./workspace-admin-api";

/**
 * What a stored customer value means beyond its JSON type, so an email can
 * word it in the recipient's language. The value itself stays as the
 * administration API returns it, which keeps it sortable.
 */
export const EmailValueFormat = Schema.Literals([
  "instant",
  "date",
  "reservation-family",
  "reservation-purpose",
  "reservation-status-group",
  "withdrawal-settlement",
  "payment-state",
  "refund-state",
  "promotion-claim-state",
  "amount",
  "basis-points",
]);
export type EmailValueFormat = typeof EmailValueFormat.Type;

/** The formats of one value's scalars by dotted path; a scalar's own is `""`. */
export const EmailValueFormats = Schema.Record(Schema.String, EmailValueFormat);
export type EmailValueFormats = typeof EmailValueFormats.Type;

/** A value's formats mirror its fields, passing through lists to their items. */
type FieldFormats<Value> = Value extends string | number | boolean
  ? EmailValueFormat
  : Value extends readonly (infer Item)[]
    ? FieldFormats<NonNullable<Item>>
    : {
        readonly [Name in keyof Value]?: FieldFormats<NonNullable<Value[Name]>>;
      };

const moneyFormats = { value: "amount" } as const;

const promotionFormats = {
  validFrom: "instant",
  validUntil: "instant",
  createdAt: "instant",
  updatedAt: "instant",
} as const;

const promotionClaimFormats = {
  state: "promotion-claim-state",
  reservationExpiresAt: "instant",
  reservedAt: "instant",
  redeemedAt: "instant",
  releasedAt: "instant",
  appliedAmount: moneyFormats,
} as const;

const paymentFormats = {
  state: "payment-state",
  refundState: "refund-state",
  amount: moneyFormats,
  refundedAmount: moneyFormats,
  refundedAt: "instant",
  createdAt: "instant",
  providerOrderCreatedAt: "instant",
  updatedAt: "instant",
} as const;

/**
 * Kept beside the field catalogue instead of in it: publications freeze the
 * catalogue's description of their fields and are refused once it differs.
 */
const customerFieldFormats: FieldFormats<AdministrationCustomerDetail> = {
  profile: {
    discountGroups: { basisPoints: "basis-points" },
    codes: {
      ...promotionFormats,
      serviceDateFrom: "date",
      serviceDateUntil: "date",
    },
    claims: promotionClaimFormats,
    vouchers: {
      ...promotionFormats,
      issuedCredit: moneyFormats,
      remainingCredit: moneyFormats,
    },
    voucherClaims: promotionClaimFormats,
  },
  activity: {
    reservations: {
      startsAt: "instant",
      endsAt: "instant",
      setupStartsAt: "instant",
      date: "date",
      type: "reservation-family",
      purpose: "reservation-purpose",
      status: { group: "reservation-status-group" },
      withdrawal: {
        refundAmount: moneyFormats,
        settlement: "withdrawal-settlement",
      },
      createdAt: "instant",
      latestPayment: paymentFormats,
      updatedAt: "instant",
    },
    transactions: { attempt: paymentFormats },
    stats: { revenue: moneyFormats, discountSavings: moneyFormats },
    marketingConsent: { grantedAt: "instant", withdrawnAt: "instant" },
  },
};

const isEmailValueFormat = Schema.is(EmailValueFormat);

const formatAtPath = (path: readonly string[]) => {
  let formats: unknown = customerFieldFormats;
  for (const name of path) {
    if (!Predicate.isObject(formats) || !Object.hasOwn(formats, name))
      return undefined;
    formats = Reflect.get(formats, name);
  }
  return isEmailValueFormat(formats) ? formats : undefined;
};

/**
 * The formats of the scalars `selection` yields, for its value to carry, or
 * undefined when all of them show as they are.
 */
export const emailCustomerValueFormats = (
  selection: EmailCustomerSelection
): EmailValueFormats | undefined => {
  const formats = (selection.fields ?? [[]]).flatMap((field) => {
    const format = formatAtPath([...selection.path, ...field]);
    return format ? [[field.join("."), format] as const] : [];
  });
  return formats.length > 0 ? Object.fromEntries(formats) : undefined;
};
