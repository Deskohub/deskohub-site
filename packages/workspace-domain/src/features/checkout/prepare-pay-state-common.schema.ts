import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import { workspaceReservationIdSchema } from "../reservation/persistence-contracts";
import {
  checkoutAttemptIdSchema,
  checkoutSessionIdSchema,
} from "./checkout-identifiers";

export const preparePayStateCommonSchema = Schema.Struct({
  locale: Schema.Literals(supportedLocales),
  checkoutSessionId: checkoutSessionIdSchema,
  checkoutAttemptId: checkoutAttemptIdSchema,
  advertisedPriceToken: Schema.NonEmptyString,
  marketingConsent: Schema.optional(Schema.Boolean),
  /** Labels a grant a browser assistant submitted through the site's tools. */
  marketingConsentSource: Schema.optional(Schema.Literal("site_tool")),
  /** Books as the signed-in account's own contact and Dotypos customer. */
  customer: Schema.optional(Schema.Literal("account")),
  /**
   * The customer's own booking they were shown and want another one beside.
   * Without it, a checkout that repeats a booking being paid or paid books
   * nothing and answers with that booking.
   */
  besidesOrderId: Schema.optional(workspaceReservationIdSchema),
});

/** A consent source only labels a grant, so it needs `marketingConsent: true`. */
export const marketingConsentSourceRequiresConsent = Schema.makeFilter<{
  readonly marketingConsent?: boolean | undefined;
  readonly marketingConsentSource?: "site_tool" | undefined;
}>(
  ({ marketingConsent, marketingConsentSource }) =>
    marketingConsentSource === undefined ||
    marketingConsent === true || {
      path: ["marketingConsentSource"],
      issue: "A marketing consent source requires marketingConsent: true",
    }
);
