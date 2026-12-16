import type { Schema } from "effect";
import {
  CreateHostedPaymentPageRequest,
  CustomerInfo,
  PaymentSession,
  Recurrence,
} from "../generated/effect.gen";

// GW0001 covers many different validation failures. Only name fields from
// our request schema, even when Nexi echoes customer data in a description.
const paths = (parent: string, fields: Schema.Struct.Fields) =>
  Object.keys(fields).flatMap((field) => [field, `${parent}.${field}`]);

const requestFields = new Map(
  [
    ...paths("order", CreateHostedPaymentPageRequest.fields.order.fields),
    ...paths("order.customerInfo", CustomerInfo.fields),
    ...paths("paymentSession", PaymentSession.fields),
    ...paths("paymentSession.recurrence", Recurrence.fields),
  ].map((path) => [path.toLowerCase(), path])
);

const reasons = [
  [/\b(?:not enabled|disabled)\b/i, "disabled"],
  [/\b(?:not supported|unsupported)\b/i, "unsupported"],
  [/\b(?:not allowed|forbidden)\b/i, "not-allowed"],
  [/\b(?:required|missing|mandatory)\b/i, "required"],
  [/\b(?:invalid|not valid)\b/i, "invalid"],
] as const;

// Some terminal-level rejections identify the service, with no field path.
const services = [
  [/\bone[ -]?click\b/i, "one-click"],
  [/\bcard[ -]?verification\b/i, "card-verification"],
  [/\b(?:recurring|recurrence)\b/i, "recurring"],
  [/\bmerchant url\b/i, "merchant-url"],
  [/\bterminal\b/i, "terminal"],
  [/\bmerchant\b/i, "merchant"],
] as const;

/** Only fixed classifications cross the log boundary, never provider text. */
export const nexiRejectionReason = (description: string | undefined) => {
  if (!description) return undefined;
  const text = description.slice(0, 512);
  const reason = reasons.find(([pattern]) => pattern.test(text))?.[1];
  const field = text
    .toLowerCase()
    .match(/\b[a-z]+(?:\.[a-z]+)*\b/g)
    ?.map((path) => requestFields.get(path))
    .find((path) => path !== undefined);
  const subject =
    field ?? services.find(([pattern]) => pattern.test(text))?.[1];
  return subject ? `${reason ?? "rejected"}.${subject}` : reason;
};
